#!/usr/bin/env node
import { localServices, installLocalService, startLocalService } from "./local-service.mjs";
import { installChat, startChat } from "./chat.mjs";
import { existsSync } from "node:fs";
import { createHmac } from "node:crypto";
import { homedir } from "node:os";
import { readFile } from "node:fs/promises";
import { loadLicense, saveLicense } from "./license.mjs";
import { addMailTest, startMailTest } from "./mail.mjs";
import { announceReady, hostService, installWindowsMsi, manageService } from "./service.mjs";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const args = process.argv.slice(2);
const [command = "start"] = args;
const dataPath = value => resolve(value ?? process.env.WORKSPACE_DATA ?? join(homedir(), ".open-workspace"));
if (command === "start" || command.startsWith("--")) {
  const { values } = parseArgs({
    args: command === "start" ? args.slice(1) : args,
    options: {
      data: { type: "string" }, port: { type: "string" }, roles: { type: "string" }, service: { type: "boolean" }, "login-link": { type: "boolean" }, help: { type: "boolean", short: "h" },
      "lan-https": { type: "boolean" }, features: { type: "string" }, without: { type: "string" }, interactive: { type: "boolean" }, answers: { type: "string" }, yes: { type: "boolean", short: "y" },
    },
  });
  if (values.help) {
    console.log("open-workspace start [--lan-https] [--data DIRECTORY] [--port PORT] [--features drive,office,… | --without chat,meet | --interactive | --answers FILE] [--roles api,collab,worker | gateway]\nBy default all built features are installed with no interactive prompt; pass --features or --without to trim features, or --interactive to choose in the terminal.\nA workspace set up with the installation console starts as WORKSPACE_AUTH=local open-workspace start --login-link.\nPeople open http://localhost:3010, or the network address HOST names, and data lives in ~/.open-workspace.\nopen-workspace admin first EMAIL [--data DIRECTORY]\nopen-workspace install [--data DIRECTORY] [--port PORT] [--ip PRIVATE_IPV4 | --domain DOMAIN] [--platform linux|darwin|win32] [--dry-run]\nopen-workspace https init --ip PRIVATE_IPV4 [--extra-ip IP] [--hostname NAME] [--data DIRECTORY] | https renew [--data DIRECTORY]\nopen-workspace https export --out FILE.cer|FILE.crt|FILE.mobileconfig|FILE.ps1|FILE.command|FILE.sh [--data DIRECTORY]\nopen-workspace https trust --os macos|windows|linux|ios|android [--out FILE] [--data DIRECTORY]\nopen-workspace https enroll --out FILE.svg [--format cer|crt|mobileconfig|ps1|command|sh] [--port PORT] [--data DIRECTORY]\nopen-workspace firewall rules|show|watch [--data DIRECTORY] [--port HTTPS_PORT] [--backend auto|firewalld|ufw|pf|windows] [--pf-hook open-workspace|system]\nopen-workspace service install [--user ACCOUNT] [--data DIRECTORY] [--port PORT] [--env-file FILE]\nopen-workspace upgrade [--force] | upgrade check | upgrade [--rollback | status] [--data DIRECTORY] [--backup-dir DIRECTORY] [--key-file FILE] [--mail-dir DIRECTORY] [--health-url URL] [--dry-run] [--json]\nWindows: open-workspace service install --msi FILE | open-workspace upgrade --msi FILE\nopen-workspace license set [--data DIRECTORY] [--file FILE]\nopen-workspace add mail --test [--data DIRECTORY]\nopen-workspace add chat [--organization ID] [--archive FILE.zst] [--port PORT] [--data DIRECTORY]\nopen-workspace add recorder --package FILE.tgz [--port PORT] [--data DIRECTORY]\nopen-workspace add llm --package FILE.tgz --assets DIRECTORY [--port PORT] [--data DIRECTORY]\nopen-workspace add speech --package FILE.tgz --assets DIRECTORY [--port PORT] [--data DIRECTORY]\nopen-workspace add media --package FILE.tgz --worker FILE [--port PORT] [--data DIRECTORY]\nopen-workspace cluster enable --database postgres://… --objects s3://… --bus redis://… [--url URL] [--address HOST:PORT] [--check]\nopen-workspace init --url URL [--address HOST:PORT]\nopen-workspace token create --roles ROLES [--expires 1h] [--uses 1]\nopen-workspace join URL --token TOKEN --roles ROLES [--address HOST:PORT]\nopen-workspace status | leave | node remove ID\nopen-workspace lb nginx|haproxy [--listen 80] [--out FILE [--watch] [--reload COMMAND]]");
  } else {
    // A workspace of one's own without accounts, asked for by name, keeps the installation console of N0.
    if (process.env.WORKSPACE_AUTH?.trim() === "local") {
      process.env.OPEN_WORKSPACE_LOCAL_INSTALLATION = values["login-link"] ? "login" : "first";
    }
    // The installer's choices (FR1): where data is kept and which features, asked the first time or given as flags or
    // a file; then accounts of the workspace's own on the loopback address and the chosen features' modules.
    const { prepareStart, nodeIo } = await import("../runtime/apps/cli/src/installer.js");
    const { featureCatalog, featureOf, installed } = await import("../runtime/apps/api/src/modules.js");
    const prepared = await prepareStart({
      data: values.data, features: values.features, without: values.without, yes: values.yes, interactive: values.interactive, answers: values.answers,
      port: values.port, env: process.env, catalog: featureCatalog, io: nodeIo(),
      modules: installed.map(module => ({ id: module.manifest.id, feature: featureOf[module.manifest.id], testing: module.manifest.testing, planned: module.manifest.state === "planned" })),
    });
    const configuredUrl = process.env.WORKSPACE_URL?.trim();
    Object.assign(process.env, prepared.variables);
    process.env.WORKSPACE_DATA = prepared.data;
    await loadLicense(process.env.WORKSPACE_DATA, process.env);
    if (values.port !== undefined) {
      if (!/^\d+$/.test(values.port) || Number(values.port) < 1 || Number(values.port) > 65535) throw new Error("Port must be between 1 and 65535.");
      process.env.PORT = values.port;
    }
    // The roles of this process, from those the machine joined for (N5): one process each, or several together.
    if (values.roles !== undefined) process.env.WORKSPACE_ROLES = values.roles;
    process.env.WORKSPACE_WEB_ROOT ??= join(root, "web");
    const { readDeploymentFile } = await import("../runtime/platform/server-core/src/config/loader.js");
    const settings = readDeploymentFile(process.env.WORKSPACE_CONFIG_FILE?.trim());
    if (!Object.hasOwn(settings ?? {}, "exchange.unitRuntime")) {
      process.env.WORKSPACE_EXCHANGE_UNIT_RUNTIME ??= "in-process";
    }
    const { secretKey } = await import("../runtime/platform/server-core/src/config/secrets.js");
    const installationKey = secretKey(process.env.WORKSPACE_SECRET_KEY, join(process.env.WORKSPACE_DATA, "secret.key"));
    // The local mail test, where `add mail --test` set it up, runs beside the server and is given to it as settings.
    await startMailTest(process.env.WORKSPACE_DATA, process.env);
    const { readNodeFile } = await import("../runtime/platform/server-core/src/cluster/node-file.js");
    const { readConfig, serviceLanHttps } = await import("../runtime/platform/server-core/src/config.js");
    for (const [role, service] of Object.entries(localServices)) {
      if (service.url && (settings?.[service.url] || settings?.[service.secret] || process.env[service.prefix + "_URL"] || process.env[service.prefix + "_SECRET"])) continue;
      try {
        if (!readNodeFile(join(prepared.data, "services", role))) continue;
        const { localServiceMembership } = await import("../runtime/apps/api/src/cluster-cli.js");
        const { HEARTBEAT_MS } = await import("../runtime/platform/core/src/cluster.js");
        const { version } = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
        const membership = await localServiceMembership(readConfig(), role);
        if (membership) {
          const running = await startLocalService({ data: prepared.data, role, version, membership, heartbeatMs: HEARTBEAT_MS, env: process.env });
          void running.stopped.catch(error => console.error("The local " + role + " could not close: " + error.message));
          if (role === "media" && !settings?.["rtc.grantKey"] && !process.env.WORKSPACE_RTC_GRANT_KEY) {
            process.env.WORKSPACE_RTC_GRANT_KEY = createHmac("sha256", installationKey).update("Open Workspace local RTC join grants").digest("base64url");
          }
        }
      } catch (error) { console.error("The local " + role + " is unavailable: " + error.message); }
    }
    if ((process.env.WORKSPACE_MODULES ?? "").split(",").includes("chat")) {
      const { localChatOrganizations } = await import("../runtime/apps/api/src/local-chat.js");
      const { localServiceMembership } = await import("../runtime/apps/api/src/cluster-cli.js");
      const { HEARTBEAT_MS } = await import("../runtime/platform/core/src/cluster.js");
      const config = readConfig();
      const organizations = await localChatOrganizations(prepared.data).catch(error => {
        console.error("Local Chat enrollment could not be read: " + error.message);
        return [];
      });
      for (const organization of organizations) {
        try {
          const membership = await localServiceMembership(config, "chat", organization);
          if (membership) {
            const running = await startChat({ data: prepared.data, membership, heartbeatMs: HEARTBEAT_MS, env: process.env });
            void running.stopped.catch(() => console.error("The local Chat homeserver could not close."));
          }
        } catch (error) { console.error("The local Chat homeserver is unavailable: " + error.message); }
      }
    }
    let lan;
    const serviceHttps = values.service && serviceLanHttps(process.env, settings);
    if (values["lan-https"] || serviceHttps) {
      const { prepareLanListener } = await import("../runtime/apps/api/src/lan-https.js");
      lan = await prepareLanListener(readConfig(), configuredUrl);
      process.env.WORKSPACE_URL = lan.origin;
    }
    await import("../runtime/apps/api/src/main.js");
    if (lan) {
      await lan.listen();
      console.log("Workspace LAN HTTPS is running at " + lan.origin);
    }
    if (values.service) {
      const { realpath } = await import("node:fs/promises");
      const release = resolve(await realpath(root), "../../..");
      await announceReady(process.env.WORKSPACE_DATA, release, process.env.HOST ?? "127.0.0.1", Number(process.env.PORT ?? 3010));
    }
  }
} else if (command === "admin" && args[1] === "first") {
  const { positionals, values } = parseArgs({ args: args.slice(2), allowPositionals: true, options: { data: { type: "string" } } });
  if (positionals.length !== 1) throw new Error("Use open-workspace admin first EMAIL [--data DIRECTORY].");
  const { installationAccountSettings } = await import("../runtime/apps/cli/src/installer.js");
  const { readConfig } = await import("../runtime/platform/server-core/src/config.js");
  const { nameFirstAdministrator } = await import("../runtime/apps/api/src/first-administrator.js");
  const config = readConfig({ ...process.env, ...installationAccountSettings(process.env), WORKSPACE_DATA: dataPath(values.data) });
  try {
    console.log(await nameFirstAdministrator(config, positionals[0]));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
} else if (command === "https" && args[1] === "enroll") {
  const { values } = parseArgs({ args: args.slice(2), options: {
    data: { type: "string" }, out: { type: "string" }, format: { type: "string", default: "cer" }, port: { type: "string" },
  } });
  const { readLanAddress } = await import("../runtime/platform/server-core/src/tls/lan.js");
  const { shareLanEnrollment } = await import("./lan-code.mjs");
  const { openLanEnrollment } = await import("../runtime/platform/server-core/src/tls/enrollment.js");
  const data = dataPath(values.data);
  const result = await shareLanEnrollment(data, await readLanAddress(data), values, openLanEnrollment);
  console.log("Open the QR code on the installation computer: " + resolve(values.out) +
    "\nRetrieve the public certificate once: " + result.url +
    "\nCompare this SHA-256 fingerprint on the receiving device before granting trust: " + result.fingerprint +
    "\nCtrl+C cancels the transfer.");
} else if (command === "https" && args[1] === "export") {
  const { values } = parseArgs({ args: args.slice(2), options: { data: { type: "string" }, out: { type: "string" } } });
  if (!values.out) throw new Error("Supply --out FILE.cer, FILE.crt, FILE.mobileconfig, FILE.ps1, FILE.command or FILE.sh for the device to enroll.");
  const { readLanAddress } = await import("../runtime/platform/server-core/src/tls/lan.js");
  const { exportLanRoot } = await import("../runtime/platform/server-core/src/tls/enrollment.js");
  const data = dataPath(values.data);
  const fingerprint = await exportLanRoot(data, await readLanAddress(data), resolve(values.out));
  console.log("Public enrollment file: " + resolve(values.out) + "\nVerify the installation's SHA-256 fingerprint: " + fingerprint);
} else if (command === "firewall" && ["show", "watch"].includes(args[1])) {
  const { values } = parseArgs({ args: args.slice(2), options: { data: { type: "string" }, port: { type: "string" }, backend: { type: "string", default: "auto" }, "pf-hook": { type: "string" } } });
  const { readLanAddress } = await import("../runtime/platform/server-core/src/tls/lan.js");
  const { readNodeFile } = await import("../runtime/platform/server-core/src/cluster/node-file.js");
  const { listenerRules, watchFirewall } = await import("./lan-firewall.mjs");
  const settings = { data: dataPath(values.data), port: Number(values.port ?? process.env.PORT ?? 3010), readAddress: readLanAddress, readNode: readNodeFile,
    async describe(url, secret) {
      const { mediaServiceClient } = await import("../runtime/modules/rtc/server/media-client.js");
      return mediaServiceClient({ url, secret, timeoutMs: 2000 }).call("node.describe", {});
    } };
  const current = () => listenerRules(settings);
  if (args[1] === "show") console.log(JSON.stringify(await current(), null, 2));
  else {
    const { selectFirewall } = await import("./firewall-host.mjs");
    const leases = await selectFirewall(values.backend, { pfHook: values["pf-hook"] });
    const stopped = new AbortController();
    process.once("SIGTERM", () => stopped.abort());
    process.once("SIGINT", () => stopped.abort());
    await watchFirewall(current, stopped.signal, () => console.error("Private firewall admission is paused. Check the enrolled address and the selected host firewall."), leases);
  }
} else if (command === "https" && ["init", "renew"].includes(args[1])) {
  const { values } = parseArgs({
    args: args.slice(2),
    options: {
      data: { type: "string" },
      ...(args[1] === "init" ? { ip: { type: "string" }, "extra-ip": { type: "string", multiple: true }, hostname: { type: "string", multiple: true } } : {}),
    },
  });
  const data = dataPath(values.data);
  const { initializeLanHttps, renewLanHttps } = await import("../runtime/platform/server-core/src/tls/lan.js");
  if (args[1] === "init") {
    if (!values.ip) throw new Error("Supply --ip with the workspace's private IPv4 address.");
    const splitValues = list => (list ?? []).flatMap(entry => entry.split(",").map(part => part.trim()).filter(Boolean));
    const extraIps = splitValues(values["extra-ip"]);
    const hostnames = splitValues(values.hostname);
    const { directory, fingerprint } = await initializeLanHttps(data, values.ip, Date.now(), {
      ...(extraIps.length ? { extraIps } : {}),
      ...(hostnames.length ? { hostnames } : {}),
    });
    console.log("Public certificate: " + join(directory, "root.pem") + "\nSHA-256: " + fingerprint + "\nServer certificate and key: " + join(directory, "server.pem"));
  } else {
    await renewLanHttps(data);
    console.log("Local HTTPS certificate renewed. A running LAN listener reloads it automatically.");
  }
} else if (command === "license" && args[1] === "set") {
  const { values } = parseArgs({ args: args.slice(2), options: { data: { type: "string" }, file: { type: "string" } } });
  if (!values.file && process.stdin.isTTY) throw new Error("Supply --file FILE or pipe the license JSON to standard input.");
  const input = values.file ? await readFile(values.file, "utf8") : await new Response(process.stdin).text();
  await saveLicense(dataPath(values.data), input);
  console.log("Deployment license stored. Restart the workspace server to apply it.");
} else if (process.platform === "win32" && (command === "service" && args[1] === "install" || command === "upgrade" && args.some(arg => arg === "--msi" || arg.startsWith("--msi=")))) {
  const { values } = parseArgs({ args: args.slice(command === "service" ? 2 : 1), options: { msi: { type: "string" } } });
  const restart = await installWindowsMsi(values.msi);
  console.log(restart ? "Windows Installer completed. Restart the machine to finish the update." : "Windows Installer completed.");
  if (restart) process.exitCode = 3010;
} else if (command === "service" && args[1] === "install") {
  const { values } = parseArgs({ args: args.slice(2), options: {
    data: { type: "string" }, user: { type: "string" }, port: { type: "string" }, "env-file": { type: "string" },
  } });
  const data = values.data ?? process.env.WORKSPACE_DATA;
  await manageService("install", {
    package: root, data: data ? resolve(data) : undefined, user: values.user, port: values.port,
    envFile: values["env-file"] && resolve(values["env-file"]),
  });
  console.log("Open Workspace service installed.");
} else if (command === "add" && Object.hasOwn(localServices, args[1])) {
  const role = args[1];
  const { values } = parseArgs({ args: args.slice(2), options: { data: { type: "string" }, package: { type: "string" }, port: { type: "string" },
    ...(role === "media" && { worker: { type: "string" } }),
    ...((role === "speech" || role === "llm") && { assets: { type: "string" } }),
  } });
  const port = Number(values.port ?? localServices[role].port);
  if ((values.port && !/^\d+$/.test(values.port)) || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error("The " + role + " port must be between 1 and 65535.");
  const data = dataPath(values.data);
  const { version } = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
  const { readConfig } = await import("../runtime/platform/server-core/src/config.js");
  const { enrollLocalService } = await import("../runtime/apps/api/src/cluster-cli.js");
  await loadLicense(data, process.env);
  await installLocalService({ data, role, archive: values.package, version, worker: values.worker, assets: values.assets });
  await enrollLocalService(readConfig({ ...process.env, WORKSPACE_DATA: data }), role, port);
  console.log("The " + role + " service is installed and enrolled. Start or restart the workspace to run it.");
  if (role === "speech" || role === "llm") console.log("In Admin, add a private OpenAI-compatible connection at http://127.0.0.1:" + port + "/v1 using the key in " + join(data, "services", role, "provider.key") + ".");
} else if (command === "add" && args[1] === "chat") {
  const { values } = parseArgs({ args: args.slice(2), options: {
    data: { type: "string" }, port: { type: "string" }, archive: { type: "string" }, organization: { type: "string" },
  } });
  const port = Number(values.port ?? 6167);
  if ((values.port && !/^\d+$/.test(values.port)) || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error("The Chat port must be between 1 and 65535.");
  const data = dataPath(values.data);
  const { DEPLOYMENT_FILE, INSTALLATION_FILE, modulesOf } = await import("../runtime/apps/cli/src/installer.js");
  const { featureOf, installed } = await import("../runtime/apps/api/src/modules.js");
  const { readConfig } = await import("../runtime/platform/server-core/src/config.js");
  const { enrollLocalService } = await import("../runtime/apps/api/src/cluster-cli.js");
  const env = { ...process.env, WORKSPACE_DATA: data };
  if (!env.WORKSPACE_CONFIG_FILE && existsSync(join(data, DEPLOYMENT_FILE))) env.WORKSPACE_CONFIG_FILE = join(data, DEPLOYMENT_FILE);
  if (!env.WORKSPACE_MODULES && existsSync(join(data, INSTALLATION_FILE))) {
    const installation = JSON.parse(await readFile(join(data, INSTALLATION_FILE), "utf8"));
    const entries = installed.map(({ manifest }) => ({ id: manifest.id, feature: featureOf[manifest.id], testing: manifest.testing, planned: manifest.state === "planned" }));
    env.WORKSPACE_MODULES = modulesOf(entries, new Set(installation.features)).join(",");
  }
  await loadLicense(data, env);
  const config = readConfig(env);
  if (config.modules && !config.modules.includes("chat")) throw new Error("Install the Chat feature for this workspace first.");
  await installChat({ data, archive: values.archive });
  await enrollLocalService(config, "chat", port, values.organization);
  console.log("The private Chat homeserver is enrolled. Start or restart the workspace to run it.");
} else if (command === "add" && args[1] === "mail") {
  const { values } = parseArgs({ args: args.slice(2), options: { data: { type: "string" }, test: { type: "boolean" } } });
  if (!values.test) throw new Error("Only the local test can be added on this machine for now: open-workspace add mail --test. Connect a mail server of your own in Admin › Apps › Mail.");
  await addMailTest({ data: dataPath(values.data) });
} else if (["cluster", "init", "token", "join", "leave", "node", "status", "lb"].includes(command)) {
  // The cluster's commands (N2): they act on this machine's data directory, the default one unless --data or WORKSPACE_DATA says.
  const at = args.indexOf("--data");
  process.env.WORKSPACE_DATA = dataPath(at >= 0 ? args[at + 1] : undefined);
  const rest = at >= 0 ? [...args.slice(0, at), ...args.slice(at + 2)] : args;
  await loadLicense(process.env.WORKSPACE_DATA, process.env);
  const { main } = await import("../runtime/apps/api/src/cluster-cli.js");
  process.exitCode = await main(rest);
} else if (command === "upgrade") {
  const { values, positionals } = parseArgs({
    args: args.slice(1),
    allowPositionals: true,
    options: {
      force: { type: "boolean" },
      check: { type: "boolean" },
      rollback: { type: "boolean" },
      "dry-run": { type: "boolean" },
      data: { type: "string" },
      "backup-dir": { type: "string" },
      from: { type: "string" },
      "key-file": { type: "string" },
      "secret-key-file": { type: "string" },
      "mail-dir": { type: "string" },
      journal: { type: "string" },
      "from-version": { type: "string" },
      "to-version": { type: "string" },
      "apply-command": { type: "string" },
      "health-url": { type: "string" },
      json: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  const singleMachine = Boolean(
    values.help || values.check || values.rollback || values["dry-run"] || values.data !== undefined ||
    values["backup-dir"] !== undefined || values.from !== undefined || values["key-file"] !== undefined ||
    values["secret-key-file"] !== undefined || values["mail-dir"] !== undefined ||
    values.journal !== undefined || values["from-version"] !== undefined || values["to-version"] !== undefined ||
    values["apply-command"] !== undefined || values["health-url"] !== undefined || values.json ||
    positionals[0] === "rollback" || positionals[0] === "status",
  );
  if (singleMachine) {
    // Single-machine pre-upgrade check, checkpointed upgrade, status, and rollback (BP41, BP44).
    await import("../runtime/apps/cli/src/main.js");
  } else {
    const host = hostService();
    // The service's data directory, where a machine of a cluster keeps its node file.
    const saved = await readFile(join(host.directory, "service.json"), "utf8").then(JSON.parse, () => undefined);
    if (saved?.data) process.env.WORKSPACE_DATA ??= saved.data;
    const { main, upgradeMember } = await import("../runtime/apps/api/src/cluster-cli.js");
    if (positionals[0] === "check") {
      // Whether this machine of a cluster may be upgraded now: every other machine back and serving (N7).
      process.exitCode = await main(["upgrade", "check"]);
    } else {
      // A machine of a cluster waits its turn, and is upgraded only once every other machine is serving; then it drains,
      // restarts with the new release and is waited for until it is back in the roster (N7). A machine alone is upgraded.
      try {
        const upgraded = await upgradeMember(async () => {
          await manageService("upgrade", { package: "@open-workspace/server@latest" }, host);
          return JSON.parse(await readFile(join(host.directory, "current/node_modules/@open-workspace/server/package.json"), "utf8")).version;
        }, { force: values.force });
        console.log("Open Workspace service upgraded to " + upgraded.release + ".");
      } catch (error) {
        console.error(error instanceof Error ? error.message : String(error));
        process.exitCode = 3;
      }
    }
  }
} else {
  await import("../runtime/apps/cli/src/main.js");
}
