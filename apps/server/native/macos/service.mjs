import { constants } from "node:fs";
import { chmod, chown, lstat, mkdir, open, readFile, readlink, rm } from "node:fs/promises";
import { join } from "node:path";
import { hostService, manageService, serviceDefinition } from "./payload/node_modules/@open-workspace/server/bin/service.mjs";

const base = "/Library/Application Support/Open Workspace Server";
const user = "_openworkspace", record = "/Users/" + user, domain = "system/org.open-workspace.server";
const files = join(base, "Package"), data = join(base, "Data"), envFile = join(base, "server.env"), logFile = join(base, "service.log");
const host = { ...hostService(), directory: join(base, "Service") };
const current = join(host.directory, "current");
const cli = "/usr/local/bin/open-workspace";
if (process.getuid() !== 0) throw new Error("Run the native service installer or removal as an administrator.");

const missing = error => { if (error.code !== "ENOENT") throw error; };
const previous = await readlink(current).catch(missing);
const definition = await readFile(host.definition, "utf8").catch(missing);
const expected = serviceDefinition("darwin", [join(current, "bin/node"), "--env-file=" + envFile,
  join(current, "node_modules/@open-workspace/server/bin/open-workspace.mjs"), "start", "--service", "--data", data], user, logFile);
if (definition !== undefined && (!previous || definition !== expected)) throw new Error("Another installation or a local change owns the launch daemon definition.");
if (previous && process.argv[2] === "install" && !definition) throw new Error("The installed launch daemon definition is missing.");
const ds = async (...args) => (await host.run("/usr/bin/dscl", [".", ...args])).stdout.trim();

async function account() {
  const home = data, title = "Open Workspace service";
  const names = (await ds("-list", "/Users")).split("\n");
  const ids = (await ds("-list", "/Users", "UniqueID")).split("\n").map(line => line.trim().split(/\s+/u));
  const own = ids.find(([name]) => name === user)?.[1];
  if (names.includes(user)) {
    const read = async key => (await ds("-read", record, key)).split(":").slice(1).join(":").trim();
    if (await read("RealName") !== title || await read("NFSHomeDirectory") !== home ||
        await read("UserShell") !== "/usr/bin/false" || await read("PrimaryGroupID") !== "1" ||
        !own || Number(own) < 450 || Number(own) > 499) throw new Error("A different account already owns " + user + ".");
    return Number(own);
  }
  // Apple's sysadminctl reserves 450–499 for local role accounts. Never reuse another account's id.
  const used = new Set(ids.map(([, id]) => Number(id)));
  let uid = 450;
  while (uid <= 499 && used.has(uid)) uid++;
  if (uid > 499) throw new Error("No local role account ID is available in 450–499.");
  await ds("-create", record, "RealName", title);
  try {
    for (const [key, value] of Object.entries({ UniqueID: String(uid), PrimaryGroupID: "1", UserShell: "/usr/bin/false",
      NFSHomeDirectory: home, IsHidden: "1", Password: "*" })) await ds("-create", record, key, value);
  } catch (error) {
    await ds("-delete", record);
    throw error;
  }
  return uid;
}

if (process.argv[2] === "install") {
  const uid = await account();
  await mkdir(data, { recursive: true, mode: 0o700 });
  if (!(await lstat(data)).isDirectory()) throw new Error("The data directory must be a real directory.");
  await chown(data, uid, 1);
  await chmod(data, 0o700);
  for (const file of [envFile, logFile]) {
    const handle = await open(file, constants.O_NOFOLLOW | constants.O_CREAT | constants.O_WRONLY | constants.O_APPEND, 0o600);
    try {
      if (!(await handle.stat()).isFile()) throw new Error("The service settings and log must be regular files.");
      await handle.chown(uid, 1);
      await handle.chmod(0o600);
    } finally { await handle.close(); }
  }
  await manageService(previous ? "upgrade" : "install", { bundle: join(files, "payload"), user, data, envFile, logFile }, host);
} else if (process.argv[2] === "remove") {
  if (await readlink(cli).catch(missing) !== join(files, "open-workspace")) throw new Error("A different command already owns " + cli + ".");
  if (definition) {
    // The operator may already have booted out this job before removing the package.
    const loaded = await host.run("/bin/launchctl", ["print", domain]).then(() => true, error => {
      if (error.code === 113) return false;
      throw error;
    });
    if (loaded) await host.run("/bin/launchctl", ["bootout", domain]);
    await rm(host.definition);
  }
  await rm(host.directory, { recursive: true, force: true });
  await host.run("/usr/sbin/pkgutil", ["--forget", "org.open-workspace.server.pkg"]);
  await rm(cli);
  await rm(files, { recursive: true });
} else {
  throw new Error("Expected install or remove.");
}
