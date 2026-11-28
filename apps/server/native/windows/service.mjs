import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { copyFile, lstat, mkdir, readFile, readdir, realpath, rm, rmdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const app = dirname(fileURLToPath(import.meta.url)), releases = join(app, "Releases");
const privateRoot = join(process.env.ProgramData, "Open Workspace Server");
const data = join(privateRoot, "Data"), logs = join(privateRoot, "Logs"), config = join(privateRoot, "server.env");
const name = "OpenWorkspace", account = "NT SERVICE\\" + name, wrapper = "OpenWorkspaceService.exe";
const system = join(process.env.SystemRoot, "System32");
const run = (binary, args) => execFileSync(join(system, binary), args, { encoding: "utf8", timeout: 45_000, windowsHide: true });
const ps = script => run("WindowsPowerShell/v1.0/powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "$ErrorActionPreference='Stop';" + script]).trim();
const sc = (...args) => run("sc.exe", args);
const query = "Get-CimInstance Win32_Service -Filter \"Name='OpenWorkspace'\"";
function service() {
  const output = ps(query + " | Select-Object PathName,StartName,StartMode,State,ProcessId | ConvertTo-Json -Compress");
  return output && JSON.parse(output);
}
const executable = dir => join(dir, wrapper);
const cli = dir => join(dir, "node_modules/@open-workspace/server/bin/open-workspace.mjs");
const samePath = (a, b) => resolve(a).toLowerCase() === resolve(b).toLowerCase();
function xmlText(value) { return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;"); }
function definition(dir) {
  // NTFS forbids double quotes in file names. Quote whole arguments, including Node's --env-file value.
  const args = ["--env-file=" + config, cli(dir), "start", "--service", "--data", data].map(arg => '"' + arg + '"').join(" ");
  return "<service><id>" + name + "</id><name>Open Workspace Server</name><description>Open Workspace Server</description>" +
    "<executable>" + xmlText(join(dir, "bin/node.exe")) + "</executable><arguments>" + xmlText(args) + "</arguments>" +
    "<workingdirectory>" + xmlText(data) + "</workingdirectory><logpath>" + xmlText(logs) +
    "</logpath><log mode=\"roll\"/><stoptimeout>20sec</stoptimeout></service>\n";
}
const releaseName = /^release-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu;
async function ownedRelease(dir) {
  if (!samePath(dirname(dir), releases) || !releaseName.test(dir.slice(dirname(dir).length + 1))) return false;
  try {
    return samePath(await realpath(dir), dir) && await readFile(join(dir, "OpenWorkspaceService.xml"), "utf8") === definition(dir);
  } catch (error) { if (error.code === "ENOENT") return false; throw error; }
}
async function prune(keep) {
  const folder = await lstat(releases).catch(error => { if (error.code !== "ENOENT") throw error; });
  if (!folder) return;
  if (!folder.isDirectory() || !samePath(await realpath(releases), releases)) throw new Error("The release directory is redirected.");
  for (const entry of await readdir(releases, { withFileTypes: true })) {
    const dir = join(releases, entry.name);
    if (entry.isDirectory() && !keep.some(value => samePath(value, dir)) && await ownedRelease(dir)) await rm(dir, { recursive: true });
  }
  if (!keep.length) await rmdir(releases).catch(error => { if (error.code !== "ENOTEMPTY") throw error; });
}
async function owned(state) {
  if (!state) return undefined;
  const path = state.PathName.replace(/^"([^"]+)"$/u, "$1"), dir = dirname(path);
  if (!samePath(path, executable(dir)) || state.StartName.toLowerCase() !== account.toLowerCase() || !await ownedRelease(dir)) {
    throw new Error("A different service or a changed definition owns the OpenWorkspace name.");
  }
  return dir;
}
function stop() {
  ps("$s=Get-Service -Name OpenWorkspace; if ($s.Status -ne 'Stopped') { $s.Stop(); $s.WaitForStatus('Stopped',[TimeSpan]::FromSeconds(30)) }");
}
async function start(dir) {
  sc("start", name);
  const { checkService } = await import(pathToFileURL(join(dirname(cli(dir)), "service.mjs")));
  await checkService({ platform: "win32", async managerPid() {
    const processId = Number(service()?.ProcessId);
    if (!processId) return 0;
    // The service manager tracks WinSW. The app declaring readiness must be its direct Node child.
    return Number(ps("Get-CimInstance Win32_Process -Filter \"ParentProcessId=" + processId + " AND Name='node.exe'\" | Select-Object -ExpandProperty ProcessId"));
  } }, data, dir);
}

function protectData() {
  // Create with its final ACL, including when ProgramData permits an ordinary user to create new directories.
  // Refuse an existing tree or configuration owned by an unrelated account or reached through a reparse point.
  ps(`
    $admins=[Security.Principal.SecurityIdentifier]'S-1-5-32-544'
    $system=[Security.Principal.SecurityIdentifier]'S-1-5-18'
    $service=([Security.Principal.NTAccount]'NT SERVICE\\OpenWorkspace').Translate([Security.Principal.SecurityIdentifier])
    $root=Join-Path ([Environment]::GetFolderPath('CommonApplicationData')) 'Open Workspace Server'
    foreach ($part in @('','Data','Logs')) {
      $path=if ($part) {Join-Path $root $part} else {$root}
      $dir=New-Object IO.DirectoryInfo $path
      $acl=New-Object Security.AccessControl.DirectorySecurity
      $acl.SetAccessRuleProtection($true,$false)
      $acl.SetOwner($admins)
      foreach ($sid in @($admins,$system,$service)) {
        $right=if ($sid -ne $service) {'FullControl'} elseif ($part) {'Modify'} else {'ReadAndExecute'}
        $rule=New-Object Security.AccessControl.FileSystemAccessRule($sid,$right,'ContainerInherit,ObjectInherit','None','Allow')
        $acl.AddAccessRule($rule)
      }
      if ($dir.Exists) {
        $owner=$dir.GetAccessControl().GetOwner([Security.Principal.SecurityIdentifier])
        if (($dir.Attributes -band [IO.FileAttributes]::ReparsePoint) -or ($owner -ne $admins -and $owner -ne $system)) { throw 'Unowned or redirected service directory.' }
        $dir.SetAccessControl($acl)
      } else { $dir.Create($acl) }
    }
    $path=Join-Path $root 'server.env'
    if ([IO.File]::Exists($path)) {
      $file=New-Object IO.FileInfo $path
      $owner=$file.GetAccessControl().GetOwner([Security.Principal.SecurityIdentifier])
      if (($file.Attributes -band [IO.FileAttributes]::ReparsePoint) -or ($owner -ne $admins -and $owner -ne $system)) { throw 'Unowned or redirected service configuration.' }
    } else { [IO.File]::Open($path,'CreateNew','Write','None').Dispose() }
    $file=New-Object IO.FileInfo $path
    $acl=New-Object Security.AccessControl.FileSecurity
    $acl.SetAccessRuleProtection($true,$false)
    $acl.SetOwner($admins)
    foreach ($sid in @($admins,$system,$service)) {
      $right=if ($sid -eq $service) {'Read'} else {'FullControl'}
      $acl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule($sid,$right,'Allow')))
    }
    $file.SetAccessControl($acl)
  `);
}

async function install() {
  const before = service(), old = await owned(before);
  if (before && !["Stopped", "Running"].includes(before.State)) throw new Error("Wait for the current service transition before installing.");
  await mkdir(releases, { recursive: true });
  if (!samePath(await realpath(releases), releases)) throw new Error("The package release directory is redirected.");
  const dir = join(releases, "release-" + randomUUID());
  await mkdir(join(dir, "bin"), { recursive: true });
  let switched = false, oldStopped = false;
  try {
    const shell = join(system, "WindowsPowerShell/v1.0/powershell.exe");
    execFileSync(shell, ["-NoProfile", "-NonInteractive", "-Command",
      "$ErrorActionPreference='Stop';Add-Type -AssemblyName System.IO.Compression.FileSystem;" +
      "[IO.Compression.ZipFile]::ExtractToDirectory($env:OW_ZIP_SOURCE,$env:OW_ZIP_TARGET)"],
      { windowsHide: true, env: { ...process.env, OW_ZIP_SOURCE: join(app, "application.zip"), OW_ZIP_TARGET: dir } });
    await copyFile(process.execPath, join(dir, "bin/node.exe"));
    await writeFile(join(dir, "OpenWorkspaceService.xml"), definition(dir), { flag: "wx" });
    await writeFile(join(dir, "previous.json"), JSON.stringify(old ?? null), { flag: "wx" });
    if (old) {
      stop(); oldStopped = true;
      sc("config", name, "binPath=", '"' + executable(dir) + '"');
    } else {
      sc("create", name, "type=", "own", "start=", "auto", "obj=", account,
        "binPath=", '"' + executable(dir) + '"', "DisplayName=", "Open Workspace Server");
    }
    switched = true;
    protectData();
    if (before?.StartMode === "Disabled") sc("config", name, "start=", "demand");
    await start(dir);
    if (before?.State === "Stopped") stop();
  } catch (error) {
    if (switched) {
      stop();
      if (old) sc("config", name, "binPath=", '"' + executable(old) + '"');
      else sc("delete", name);
    }
    if (oldStopped && before.State === "Running") await start(old);
    await rm(dir, { recursive: true, force: true });
    throw error;
  } finally {
    if (old && before.StartMode === "Disabled") sc("config", name, "start=", "disabled");
  }
}

const [action, ...args] = process.argv.slice(2);
if (action === "install") await install();
else if (action === "remove") {
  const current = await owned(service());
  if (current) { stop(); sc("delete", name); }
  await prune([]);
} else if (action === "commit") {
  // MSI schedules this cleanup only once its installation transaction is being committed.
  const current = await owned(service());
  if (!current) throw new Error("The package has no registered release.");
  const previous = JSON.parse(await readFile(join(current, "previous.json"), "utf8"));
  await prune(previous ? [current, previous] : [current]);
} else if (action === "run") {
  const dir = await owned(service());
  if (!dir) throw new Error("The Windows service is not installed.");
  if (["service", "upgrade"].includes(args[0])) throw new Error("Install, repair, upgrade or remove the native service using Windows Installer.");
  const result = spawnSync(join(dir, "bin/node.exe"), [cli(dir), ...args], { stdio: "inherit" });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
} else throw new Error("Expected install, commit, remove or run.");
