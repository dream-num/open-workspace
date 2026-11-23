import { execFile as exec } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, readlink, rename, rm, symlink, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { userInfo } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";

const execFile = promisify(exec);
const name = "org.open-workspace.server";
const text = value => {
  if (!value || /[\u0000-\u001f\u007f]/u.test(value)) throw new Error("A service setting contains an empty value or control character.");
  return value;
};
const systemd = value => '"' + text(value).replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("%", "%%").replaceAll("$", () => "$$") + '"';
const xml = value => text(value).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

export function serviceDefinition(platform, args, user) {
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
    '<key>RunAtLoad</key><true/><key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>', '</dict></plist>', '',
  ].join("\n");
  throw new Error("Service installation supports systemd on Linux and launchd on macOS.");
}

export function hostService() {
  const platform = process.platform;
  if (platform !== "darwin" && platform !== "linux") throw new Error("Service installation supports Linux and macOS.");
  return {
    platform,
    directory: platform === "linux" ? "/opt/open-workspace" : "/usr/local/lib/open-workspace",
    definition: platform === "linux" ? "/etc/systemd/system/open-workspace.service" : "/Library/LaunchDaemons/" + name + ".plist",
    user: process.env.SUDO_USER || userInfo().username,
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
  await mkdir(directory, { recursive: true });
  const lock = join(directory, ".installing");
  await mkdir(lock);
  let release, old, priorDefinition, written = false, switched = false;
  try {
    try { old = await readlink(join(directory, "current")); }
    catch (error) { if (error.code !== "ENOENT") throw error; }
    try { priorDefinition = await readFile(host.definition, "utf8"); }
    catch (error) { if (error.code !== "ENOENT") throw error; }
    if (!old && priorDefinition) throw new Error("An existing service definition already owns " + host.definition);
    if (action === "upgrade" && (!old || !priorDefinition)) throw new Error("Install the service before upgrading it.");
    release = await mkdtemp(join(directory, "release-"));
    await host.run("npm", ["install", "--prefix", release, "--install-links", "--omit=dev", "--no-audit", "--no-fund", "--", options.package]);
    // The operating-system account must be able to traverse the root-owned release directory.
    await chmod(release, 0o755);
    const bin = "node_modules/@open-workspace/server/bin/open-workspace.mjs";
    await host.run(process.execPath, [join(release, bin), "--help"]);
    if (action === "install") {
      const user = options.user ?? host.user;
      const data = options.data ?? join(await accountHome(user, host), ".open-workspace");
      const args = [process.execPath];
      if (options.envFile) args.push("--env-file=" + options.envFile);
      args.push(join(directory, "current", bin), "start", "--data", data);
      if (options.port) args.push("--port", options.port);
      await writeDefinition(host, serviceDefinition(host.platform, args, user));
      written = true;
    }
    await point(directory, release);
    switched = true;
    if (action === "upgrade") await restart(host);
    else if (host.platform === "linux") {
      await host.run("systemctl", ["daemon-reload"]);
      await host.run("systemctl", ["enable", "open-workspace.service"]);
      await restart(host);
    } else {
      if (old) await host.run("launchctl", ["bootout", "system/" + name]);
      await host.run("launchctl", ["bootstrap", "system", host.definition]);
    }
  } catch (error) {
    if (switched && old) await point(directory, old);
    if (written) {
      if (priorDefinition) await writeDefinition(host, priorDefinition);
      else await rm(host.definition, { force: true });
      if (host.platform === "linux") await host.run("systemctl", ["daemon-reload"]);
    }
    if (switched && !old) await rm(join(directory, "current"), { force: true });
    if (switched && old) {
      if (host.platform === "darwin" && written) await host.run("launchctl", ["bootstrap", "system", host.definition]);
      else await restart(host);
    }
    if (release) await rm(release, { recursive: true, force: true });
    throw error;
  } finally { await rm(lock, { recursive: true, force: true }); }
}
