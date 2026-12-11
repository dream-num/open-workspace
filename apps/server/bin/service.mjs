import { execFile as exec } from "node:child_process";
import { chmod, cp, mkdir, mkdtemp, readFile, readlink, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { networkInterfaces, userInfo } from "node:os";
import { dirname, extname, join, win32 } from "node:path";
import { promisify } from "node:util";
import { setTimeout as wait } from "node:timers/promises";

const execFile = promisify(exec);
const name = "org.open-workspace.server";
const text = value => {
  if (!value || /[\u0000-\u001f\u007f]/u.test(value)) throw new Error("A service setting contains an empty value or control character.");
  return value;
};
const systemd = value => '"' + text(value).replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("%", "%%").replaceAll("$", () => "$$") + '"';
const xml = value => text(value).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

export function serviceDefinition(platform, args, user, logFile) {
  if (!/^[a-z_][a-z0-9_.-]*\$?$/iu.test(user)) throw new Error("Supply a valid operating-system account for the service.");
  if (platform === "linux") return [
    "[Unit]", "Description=Open Workspace", "After=network.target", "", "[Service]",
    "Type=simple", "User=" + user, "ExecStart=" + args.map(systemd).join(" "), "Restart=on-failure",
    "UMask=0077", "", "[Install]", "WantedBy=multi-user.target", "",
  ].join("\n");
  if (platform === "darwin") return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0"><dict>', '<key>Label</key><string>' + name + '</string>',
    '<key>UserName</key><string>' + xml(user) + '</string>', '<key>ProgramArguments</key><array>',
    ...args.map(value => "<string>" + xml(value) + "</string>"), '</array>',
    ...(logFile ? ['<key>StandardOutPath</key><string>' + xml(logFile) + '</string>', '<key>StandardErrorPath</key><string>' + xml(logFile) + '</string>'] : []),
    '<key>RunAtLoad</key><true/><key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>', '</dict></plist>', '',
  ].join("\n");
  throw new Error("Service installation supports systemd on Linux and launchd on macOS.");
}

/** Windows Installer owns elevation, registration and rollback. Pass one local package via an argument vector. */
export async function installWindowsMsi(file, host = { resolve: realpath, stat, run: execFile, systemRoot: process.env.SystemRoot }) {
  if (!file || extname(file).toLowerCase() !== ".msi") throw new Error("Select the local Open Workspace Server installer with --msi FILE.msi.");
  const path = await host.resolve(file);
  if (!/^[a-z]:[\\/]/iu.test(path) || !(await host.stat(path)).isFile()) throw new Error("Select an MSI file on a local drive.");
  try {
    await host.run(win32.join(host.systemRoot, "System32", "msiexec.exe"), ["/i", path, "/passive", "/norestart"]);
    return false;
  } catch (error) {
    // 3010 means Windows Installer committed the package and the operator needs to restart this machine.
    if (error.code === 3010) return true;
    throw error;
  }
}

export function hostService() {
  const platform = process.platform;
  if (platform !== "darwin" && platform !== "linux") throw new Error("Service installation supports Linux and macOS.");
  return {
    platform,
    directory: platform === "linux" ? "/opt/open-workspace" : "/usr/local/lib/open-workspace",
    definition: platform === "linux" ? "/etc/systemd/system/open-workspace.service" : "/Library/LaunchDaemons/" + name + ".plist",
    user: process.env.SUDO_USER || userInfo().username,
    inspect: file => readFile(file, "utf8").then(source => { if (!source.startsWith("#!/usr/bin/env node")) throw new Error("The staged server executable is missing."); }),
    run: (command, args) => execFile(command, args),
  };
}

async function point(directory, target) {
  const link = join(directory, ".current-" + randomUUID());
  await symlink(target, link, "dir");
  try { await rename(link, join(directory, "current")); } finally { await rm(link, { force: true }); }
}

async function restart(host) {
  if (host.platform === "linux") return host.run("systemctl", ["restart", "open-workspace.service"]);
  return host.run("launchctl", ["kickstart", "-k", "system/" + name]);
}

// The packaged entry writes this after the API has listened. The service manager knows which PID it owns.
export async function announceReady(data, release, host, port) {
  const path = join(data, ".service-ready.json");
  const temporary = path + "." + randomUUID();
  try {
    await writeFile(temporary, JSON.stringify({ pid: process.pid, release, host, port }), { flag: "wx", mode: 0o600 });
    await rename(temporary, path);
  } finally { await rm(temporary, { force: true }); }
}

async function managerPid(host) {
  if (host.managerPid) return host.managerPid();
  if (host.platform === "linux") {
    return Number((await host.run("systemctl", ["show", "--property=MainPID", "--value", "open-workspace.service"])).stdout.trim());
  }
  const state = await host.run("launchctl", ["print", "system/" + name]);
  return Number(/^\s*pid = (\d+)$/mu.exec(state.stdout)?.[1]);
}

export async function checkService(host, data, release) {
  const allowed = new Set(["127.0.0.1", "::1"]);
  try {
    for (const entry of Object.values(networkInterfaces()).flat()) if (entry) allowed.add(entry.address);
  } catch { /* Restricted hosts may expose only their loopback address. */ }
  const until = Date.now() + (host.startTimeout ?? 60000);
  while (Date.now() < until) {
    try {
      const state = JSON.parse(await readFile(join(data, ".service-ready.json"), "utf8"));
      const address = ["0.0.0.0", "localhost"].includes(state.host) ? "127.0.0.1" : state.host === "::" ? "::1" : state.host;
      if (state.release === release && allowed.has(address) && Number.isInteger(state.port) && state.port > 0 && state.port <= 65535 &&
          state.pid > 0 && state.pid === await managerPid(host)) {
        const url = "http://" + (address.includes(":") ? "[" + address + "]" : address) + ":" + state.port + "/workspace-api/health/ready";
        const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(1200) });
        if (response.ok && (await response.json()).ready === true && state.pid === await managerPid(host)) return;
      }
    } catch { /* The previous process may have exited while the replacement is opening its database. */ }
    await wait(150);
  }
  throw new Error("The new service process did not report ready before the startup timeout.");
}

async function writeDefinition(host, text) {
  await mkdir(dirname(host.definition), { recursive: true });
  const temporary = host.definition + "." + randomUUID();
  try { await writeFile(temporary, text, { flag: "wx", mode: 0o644 }); await rename(temporary, host.definition); }
  finally { await rm(temporary, { force: true }); }
}

export async function accountHome(user, host) {
  if (host.platform === "linux") {
    const { stdout } = await host.run("getent", ["passwd", user]);
    const row = stdout.trim().split(":");
    if (row[0] === user && row[5]?.startsWith("/")) return row[5];
  }
  if (host.platform === "darwin") {
    const { stdout } = await host.run("dscl", [".", "-read", "/Users/" + user, "NFSHomeDirectory"]);
    const home = stdout.trim().replace(/^NFSHomeDirectory: /u, "");
    if (home.startsWith("/")) return home;
  }
  throw new Error("Could not resolve the service account's home. Supply --data with its data directory.");
}

// Stage the distribution before switching the service. Its path survives cleanup of the npx cache.
export async function manageService(action, options, host = hostService()) {
  const { directory } = host;
  const switchRelease = host.point ?? point;
  if (options.port !== undefined && (!/^\d+$/u.test(options.port) || Number(options.port) < 1 || Number(options.port) > 65535)) {
    throw new Error("Port must be between 1 and 65535.");
  }
  if (action === "install" && (options.user ?? host.user) === "root") throw new Error("Choose a non-root service account with --user.");
  await mkdir(directory, { recursive: true });
  // SQLite releases its OS lock even if the installer is killed. It does not depend on a PID file.
  const { default: Database } = await import("libsql");
  const lock = new Database(join(directory, "service-lock.sqlite"));
  const stateFile = join(directory, "service.json");
  let release, old, saved, data, priorDefinition, written = false, switched = false;
  let previousUnloaded = false, candidateLoaded = false;
  try {
    lock.exec("BEGIN IMMEDIATE");
    try { saved = JSON.parse(await readFile(stateFile, "utf8")); } catch (error) { if (error.code !== "ENOENT") throw error; }
    try { old = await readlink(join(directory, "current")); }
    catch (error) { if (error.code !== "ENOENT") throw error; }
    try { priorDefinition = await readFile(host.definition, "utf8"); }
    catch (error) { if (error.code !== "ENOENT") throw error; }
    if (!old && priorDefinition) throw new Error("An existing service definition already owns " + host.definition);
    if (action === "upgrade" && (!old || !priorDefinition || !saved?.data)) throw new Error("Install the service before upgrading it.");
    release = await mkdtemp(join(directory, "release-"));
    if (options.bundle) {
      // A native package already contains the target's Node executable and production dependencies.
      await cp(options.bundle, release, { recursive: true, verbatimSymlinks: true });
    } else {
      await host.run("npm", ["install", "--prefix", release, "--install-links", "--ignore-scripts", "--omit=dev", "--no-audit", "--no-fund", "--", options.package]);
    }
    // The operating-system account must be able to traverse the root-owned release directory.
    await chmod(release, 0o755);
    const bin = "node_modules/@universpace/ows/bin/open-workspace.mjs";
    if (host.inspect) await host.inspect(join(release, bin));
    if (action === "install") {
      const user = options.user ?? host.user;
      data = options.data ?? join(await accountHome(user, host), ".open-workspace");
      const args = [options.bundle ? join(directory, "current", "bin", "node") : process.execPath];
      if (options.envFile) args.push("--env-file=" + options.envFile);
      args.push(join(directory, "current", bin), "start", "--service", "--data", data);
      if (options.port) args.push("--port", options.port);
      await writeDefinition(host, serviceDefinition(host.platform, args, user, options.logFile));
      written = true;
    }
    data ??= saved.data;
    await switchRelease(directory, release);
    switched = true;
    if (action === "upgrade") await restart(host);
    else if (host.platform === "linux") {
      await host.run("systemctl", ["daemon-reload"]);
      await host.run("systemctl", ["enable", "open-workspace.service"]);
      await restart(host);
    } else {
      if (old) {
        await host.run("launchctl", ["bootout", "system/" + name]);
        previousUnloaded = true;
      }
      await host.run("launchctl", ["bootstrap", "system", host.definition]);
      candidateLoaded = true;
    }
    await (host.check ?? checkService)(host, data, release);
    if (action === "install") await writeDefinition({ definition: stateFile }, JSON.stringify({ data }));
  } catch (error) {
    if (switched && !old && host.platform === "linux") await host.run("systemctl", ["disable", "--now", "open-workspace.service"]);
    if (candidateLoaded) await host.run("launchctl", ["bootout", "system/" + name]);
    if (switched && old) await switchRelease(directory, old);
    if (written) {
      if (priorDefinition) await writeDefinition(host, priorDefinition);
      else await rm(host.definition, { force: true });
      if (host.platform === "linux") await host.run("systemctl", ["daemon-reload"]);
    }
    if (switched && !old) await rm(join(directory, "current"), { force: true });
    if (switched && old) {
      if (previousUnloaded) await host.run("launchctl", ["bootstrap", "system", host.definition]);
      else if (host.platform === "linux" || action === "upgrade") await restart(host);
      if (saved?.data) await (host.check ?? checkService)(host, saved.data, old);
    }
    if (release) await rm(release, { recursive: true, force: true });
    throw error;
  } finally { lock.close(); }
}
