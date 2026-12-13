import { join } from "node:path";
import { publicOriginForStartup } from "@open-workspace/server-core/tls/public";
import { sealer, secretKey } from "@open-workspace/server-core/config/secrets";
import { readConfig } from "@open-workspace/server-core/config";
import { ModuleError } from "@open-workspace/server-core/host";
import { CapabilityRuleError } from "@open-workspace/server-core/capabilities";
import { SettingError } from "@open-workspace/server-core/module";
import { createLogger, logConsole } from "./logs.ts";
import { enablePending } from "./enable.ts";
import { prepareLanListener } from "./lan-https.ts";
import { installed } from "./modules.ts";
import { compose, version } from "./server.ts";

/*
 * Starts the workspace server: reads the settings, puts the server together (server.ts) and listens. Settings
 * that do not add up, modules that cannot start and capabilities that break the catalog's rules stop it here,
 * with the reason, before it listens.
 */
function stop(error: unknown): never {
  console.error(`Workspace server did not start: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}

let config = (() => {
  try {
    return readConfig();
  } catch (error) {
    stop(error);
  }
})();
// The server's log (N7): with WORKSPACE_LOG=json, whatever writes to the console writes a line of it too, so that a
// collector reads every line of the process the same way.
const log = createLogger(config.log).with({ ...(config.node ? { node: config.node.node } : {}), roles: config.roles.join(",") });
if (config.log.format === "json") logConsole(log);
// A media-only member forwards the cluster's control requests to its local SFU without opening the stores.
if (config.node?.roles.length === 1 && config.node.roles[0] === "media") {
  const { startMediaAgent } = await import("@open-workspace/rtc-server/media-cluster");
  const agent = await startMediaAgent(config.node, config.variables.WORKSPACE_RTC_MEDIA_URL).catch(stop);
  console.info("Workspace media agent is running.");
  process.send?.("ready");
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, async () => { await agent.close(); process.exit(0); });
  }
  await new Promise(() => undefined);
}
// The gateway holds none of the stores and starts none of the modules: it only sends requests on (N5).
if (config.roles.includes("gateway")) {
  const { startGatewayProcess } = await import("./gateway.ts");
  const running = await startGatewayProcess(config).catch((error: unknown) => stop(error));
  console.info(`Workspace gateway is running at ${config.gatewayTls ? "https" : "http"}://${config.host}:${running.port}`);
  process.send?.("ready");
  let ending = false;
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, async () => {
      if (ending) return;
      ending = true;
      await running.close();
      process.exit(0);
    });
  }
  await new Promise(() => undefined);
}
// A move to a cluster's stores that the running server was asked for (workspace.cluster.enable) is made now, before
// anything is opened; this machine then starts as the cluster's first, on the settings the move left (N2).
if (await enablePending(config, { version, features: installed.filter((module) => !module.manifest.testing).map((module) => module.manifest.id), log: (line) => console.info(line) })) {
  try {
    config = readConfig();
  } catch (error) {
    stop(error);
  }
}
config = await publicOriginForStartup(config, sealer(() => secretKey(config.secretKey, join(config.data, "secret.key"))));
const lanHttps = process.argv.includes("--serve-lan-https");
const lan = lanHttps
  ? await prepareLanListener(config, config.url).catch((error: unknown) => stop(error))
  : undefined;
if (lan) config = { ...config, url: lan.origin };
const installation = process.env.OPEN_WORKSPACE_LOCAL_INSTALLATION;
const server = await compose(config, undefined, installation ? { loginLink: installation === "login" } : undefined, { log }).catch((error: unknown) => {
  if (error instanceof SettingError || error instanceof ModuleError || error instanceof CapabilityRuleError) stop(error);
  throw error;
});

// A process that is the worker alone listens for nothing: it delivers events and runs tasks (WORKSPACE_WORKER).
let lanRunning: Awaited<ReturnType<NonNullable<typeof lan>["listen"]>> | undefined;
if (config.worker === "only") {
  console.info(`Workspace worker is running; data in ${config.data}`);
} else try {
  await server.app.listen({ port: config.port, host: config.host });
} catch (error) {
  // Without this a busy port ends in a stack trace. The usual cause is a second start while one is running.
  stop((error as NodeJS.ErrnoException).code === "EADDRINUSE"
    ? `${config.host}:${config.port} is in use. If a workspace server is already running (pnpm dev starts one), nothing more is needed; otherwise free the port or set PORT.`
    : error);
}
if (lan) {
  try {
    lanRunning = await lan.listen();
  } catch (error) {
    await server.close().catch(() => undefined);
    stop(error);
  }
  console.info(`Workspace LAN HTTPS is running at ${lan.origin}`);
}
if (config.worker !== "only") console.info(`Workspace server is running at http://${config.host}:${config.port} as ${config.roles.join(", ")}; data in ${config.data}`);
let closing = false;
async function shutdown() {
  if (closing) return;
  closing = true;
  await lanRunning?.close();
  await server.close();
  process.exit(0);
}
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, shutdown);
// A forked worker can drain on IPC disconnect even on Windows, where SIGTERM terminates it immediately.
if (process.send && config.worker === "only") process.once("disconnect", shutdown);
// `pnpm dev` waits for this before it starts the page.
process.send?.("ready");
for (const note of await server.notes()) console.info(note);
