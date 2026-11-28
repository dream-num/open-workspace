import { readFile, readlink, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { hostService, manageService, serviceDefinition } from "./payload/node_modules/@open-workspace/server/bin/service.mjs";

const host = { ...hostService(), directory: "/opt/open-workspace-native" };
const bundle = join(dirname(fileURLToPath(import.meta.url)), "payload");
const current = join(host.directory, "current");
const user = "open-workspace", data = "/var/lib/open-workspace", envFile = "/etc/open-workspace/server.env";
const previous = await readlink(current).catch(error => { if (error.code !== "ENOENT") throw error; });

const fragment = (await host.run("systemctl", ["show", "--property=FragmentPath", "--value", "open-workspace.service"])).stdout.trim();
const definition = await readFile(host.definition, "utf8").catch(error => { if (error.code !== "ENOENT") throw error; });
const expected = serviceDefinition("linux", [join(current, "bin/node"), "--env-file=" + envFile,
  join(current, "node_modules/@open-workspace/server/bin/open-workspace.mjs"), "start", "--service", "--data", data], user);
if (previous && (fragment && fragment !== host.definition || definition !== undefined && definition !== expected)) {
  throw new Error("The service definition has changed. Review it before changing this installation.");
}

if (process.argv[2] === "install") {
  if (!previous && (fragment || definition !== undefined)) throw new Error("Another installation already owns open-workspace.service.");
  await manageService(previous ? "upgrade" : "install", { bundle, user, data, envFile }, host);
} else if (process.argv[2] === "remove") {
  // Leave the account and its data for a reinstall, including after an interrupted removal.
  if (previous) {
    if (definition !== undefined) {
      await host.run("systemctl", ["disable", "--now", "open-workspace.service"]);
      await rm(host.definition);
    }
    await host.run("systemctl", ["daemon-reload"]);
    await rm(host.directory, { recursive: true });
  }
} else {
  throw new Error("Expected install or remove.");
}
