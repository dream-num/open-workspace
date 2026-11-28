import assert from "node:assert/strict";
import { enrollServiceHttps } from "../verify-https.mjs";
import { spawnSync } from "node:child_process";
import { access, copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { archiveWindows, packWindows, stageWindows } from "./build.mjs";

const [mode, source, outputOption, keepDirectory] = process.argv.slice(2);
if (outputOption && (outputOption !== "--output" || !keepDirectory)) throw new Error("Use --output DIRECTORY to keep the qualified MSI.");
if (mode !== "--disposable" || !source || process.platform !== "win32") throw new Error("Run on a disposable Windows x64 machine with an elevated shell and an application tarball.");
const app = join(process.env.ProgramFiles, "Open Workspace Server"), root = join(process.env.ProgramData, "Open Workspace Server");
const work = await mkdtemp(join(tmpdir(), "ow-msi-drill-"));
const system = join(process.env.SystemRoot, "System32"), ps = join(system, "WindowsPowerShell/v1.0/powershell.exe"), sc = join(system, "sc.exe");
const setting = join(root, "server.env"), data = join(root, "Data");
const account = "nt service\\openworkspace";
const safe = text => text.replace(/#\/setup\/[\w-]+/gu, "#/setup/[redacted]");
function run(binary, args, options = {}) {
  const answer = spawnSync(binary, args, { encoding: "utf8", windowsHide: true, maxBuffer: 1024 * 1024, timeout: 120_000, ...options });
  if (answer.error || answer.status !== 0) throw new Error(binary + " failed (" + (answer.error?.code ?? answer.status) + "). " + safe(answer.stderr ?? ""));
  return answer.stdout.trim();
}
const powershell = script => run(ps, ["-NoProfile", "-NonInteractive", "-Command", "$ErrorActionPreference='Stop';" + script]);
const probe = () => powershell("Get-CimInstance Win32_Service -Filter \"Name='OpenWorkspace'\" | Select-Object StartName,PathName,ProcessId,State,StartMode | ConvertTo-Json -Compress");
const query = () => JSON.parse(probe());
// The installed command resolves its versioned Node and releases the MSI-owned bootstrap before an upgrade.
const cli = (args, input) => run(join(system, "cmd.exe"), ["/d", "/s", "/c",
  '"' + [join(app, "open-workspace.cmd"), ...args].map(arg => '"' + arg + '"').join(" ") + '"'], {
  windowsVerbatimArguments: true, timeout: 270_000,
  env: { ...process.env, WORKSPACE_SERVER: "http://localhost:3010", XDG_CONFIG_HOME: join(work, "profile") }, input,
});
let installNumber = 0;
async function msi(option, path, succeeds = true) {
  const log = join(work, "msi-" + ++installNumber + ".log");
  const out = spawnSync(join(system, "msiexec.exe"), [option, path, "/qn", "/norestart", "/l*v", log], { windowsHide: true, timeout: 270_000 });
  // With /norestart Windows Installer may finish successfully and request a later restart.
  const completed = out.status === 0 || out.status === 3010;
  if (out.error || completed !== succeeds) {
    // MSI writes verbose logs in UTF-16LE. Keep diagnostics, excluding property dumps or application output.
    const lines = (await readFile(log, "utf16le").catch(() => "")).split(/\r?\n/u);
    const selected = lines.filter(line => /(?:Error:|Error [0-9]{3,}|returned actual error code|Return value 3|Exception|failed \()/iu.test(line));
    throw new Error("Windows Installer " + option + " returned " + (out.error?.code ?? out.status) + ". " + safe(selected.slice(-18).join("\n")));
  }
  if (out.status === 3010) console.info("Windows Installer completed " + option + " and requested a restart.");
}
async function running() {
  const state = query();
  assert.equal(state.StartName.toLowerCase(), account);
  assert.equal(state.State, "Running");
  const ready = JSON.parse(await readFile(join(data, ".service-ready.json"), "utf8"));
  assert.equal(state.PathName.toLowerCase(), ('"' + join(ready.release, "OpenWorkspaceService.exe") + '"').toLowerCase());
  const child = JSON.parse(powershell("Get-CimInstance Win32_Process -Filter \"ProcessId=" + Number(ready.pid) + "\" | Select-Object ParentProcessId,ExecutablePath | ConvertTo-Json -Compress"));
  assert.equal(child.ParentProcessId, state.ProcessId);
  assert.equal(child.ExecutablePath.toLowerCase(), join(ready.release, "bin/node.exe").toLowerCase());
  assert.equal((await fetch("http://localhost:3010/workspace-api/health/ready")).status, 200);
  return ready.release;
}
try {
  for (const path of [app, root]) await assert.rejects(access(path), { code: "ENOENT" });
  assert.equal(probe(), "");
  const stage = join(work, "build"), output = join(work, "packages");
  await mkdir(stage);
  const version = await stageWindows(stage, resolve(source));
  const first = await packWindows(stage, output, version, "1");
  const digest = createHash("sha256");
  for await (const chunk of createReadStream(first)) digest.update(chunk);
  console.log("Windows", powershell("[Environment]::OSVersion.Version.ToString()"), process.arch, "MSI SHA-256", digest.digest("hex"));
  const other = join(system, "cmd.exe");
  run(sc, ["create", "OpenWorkspace", "binPath=", other]);
  await msi("/i", first, false);
  assert.equal(query().PathName.toLowerCase(), other.toLowerCase());
  await assert.rejects(access(root), { code: "ENOENT" });
  run(sc, ["delete", "OpenWorkspace"]);
  run(process.execPath, [join(stage, "runtime/node_modules/@open-workspace/server/bin/open-workspace.mjs"), "service", "install", "--msi", first], { timeout: 270_000 });
  const original = await running();
  const logName = (await readdir(join(root, "Logs"))).find(file => file.endsWith(".out.log"));
  assert.ok(logName);
  const configRules = JSON.parse(powershell(
    "$p=Join-Path ([Environment]::GetFolderPath('CommonApplicationData')) 'Open Workspace Server/server.env'; " +
    "@([IO.File]::GetAccessControl($p).GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]) | ForEach-Object { $_.IdentityReference.Value }) | ConvertTo-Json -Compress"));
  assert.ok(configRules.includes("S-1-5-18") && configRules.includes("S-1-5-32-544") && configRules.some(sid => sid.startsWith("S-1-5-80-")));
  assert.equal(configRules.length, 3);
  const link = (await readFile(join(root, "Logs", logName), "utf8")).match(/Set up the workspace: (http:\/\/[^\s]+)/u)?.[1];
  assert.ok(link && new URL(link).origin === "http://localhost:3010");
  cli(["setup", link, "--name", "Native Test", "--email", "native@example.com", "--organization", "Native acceptance", "--password-stdin"], "native lantern orchard river\n");
  const doc = JSON.parse(cli(["office", "document", "create", "--input", "-"], JSON.stringify({ kind: "smartdoc", name: "Windows installation", text: "Retain my document" })));
  const key = await readFile(join(data, "secret.key"));
  assert.match(cli(["office", "doc", "read", "--input", "-"], JSON.stringify({ id: doc.id })), /Retain my document/u);
  const credentials = { email: "native@example.com", password: "native lantern orchard river" };
  const readDocument = await enrollServiceHttps({
    data, port: 3010, credentials, cli: args => cli(args),
  });
  const settings = "WORKSPACE_SERVICE_LAN_HTTPS=true\n";
  await writeFile(setting, settings);
  const retained = async () => {
    assert.match(JSON.stringify(await readDocument(doc.id)), /Retain my document/u);
    assert.deepEqual(await readFile(join(data, "secret.key")), key);
    assert.equal(await readFile(setting, "utf8"), settings);
    assert.equal(query().StartName.toLowerCase(), account);
  };
  powershell("Stop-Service OpenWorkspace; (Get-Service OpenWorkspace).WaitForStatus('Stopped',[TimeSpan]::FromSeconds(30)); Start-Service OpenWorkspace");
  for (let attempt = 0; ; attempt++) {
    try { assert.equal(await running(), original); break; } catch (error) { if (attempt === 30) throw error; await wait(500); }
  }
  await retained();
  const offline = mode => {
    const state = query();
    assert.equal(state.State, "Stopped");
    assert.equal(state.StartMode, mode);
    return state.PathName;
  };
  const restart = async () => {
    powershell("Set-Service OpenWorkspace -StartupType Manual; Start-Service OpenWorkspace");
    for (let attempt = 0; ; attempt++) {
      try { return await running(); } catch (error) { if (attempt === 30) throw error; await wait(500); }
    }
  };
  powershell("Stop-Service OpenWorkspace; Set-Service OpenWorkspace -StartupType Disabled");
  const good = await packWindows(stage, output, version, "2");
  cli(["upgrade", "--msi", good]);
  const approvedPath = offline("Disabled");
  await writeFile(join(stage, "runtime/node_modules/@open-workspace/server/bin/open-workspace.mjs"), "process.exit(19);\n");
  await archiveWindows(stage);
  const broken = await packWindows(stage, output, version, "3");
  await msi("/i", broken, false);
  assert.equal(offline("Disabled"), approvedPath);
  const upgraded = await restart();
  assert.notEqual(upgraded, original);
  await retained();
  await msi("/i", broken, false);
  assert.equal(await running(), upgraded);
  await retained();
  powershell("Stop-Service OpenWorkspace");
  await msi("/fa", good);
  offline("Manual");
  await restart();
  assert.equal((await readdir(join(app, "Releases"))).filter(name => name.startsWith("release-")).length, 2);
  await retained();
  await msi("/x", good);
  assert.equal(probe(), "");
  assert.deepEqual(await readFile(join(data, "secret.key")), key);
  await msi("/i", good);
  await running();
  await retained();
  await msi("/x", good);
  assert.equal(probe(), "");
  if (keepDirectory) {
    await mkdir(keepDirectory, { recursive: true });
    await copyFile(first, join(keepDirectory, basename(first)));
  }
  console.log("The genuine Windows service passed setup, stop/start, upgrade, failed activation, repair, removal and reinstall.");
} finally { await rm(work, { recursive: true, force: true }); }
