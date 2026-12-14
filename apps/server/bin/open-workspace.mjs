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
import { dirname, extname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const dataPath = value => resolve(value ?? process.env.WORKSPACE_DATA ?? join(homedir(), ".open-workspace"));
const wantsHelp = list => list.includes("--help") || list.includes("-h");

class CliUsageError extends Error {}
class CliNotConfiguredError extends Error {
  constructor(message, hint) {
    super(message);
    this.hint = hint;
  }
}

function parseOptions(config) {
  try {
    return parseArgs(config);
  } catch (error) {
    if (error instanceof Error && error.code?.startsWith("ERR_PARSE_ARGS_")) {
      throw new CliUsageError(error.message);
    }
    throw error;
  }
}

async function readLanAddressSafe(data, readLanAddress) {
  try {
    return await readLanAddress(data);
  } catch (error) {
    if (error?.code === "ENOENT") {
      throw new CliNotConfiguredError(
        `LAN HTTPS is not initialized in ${data}.`,
        `Run ows https init --ip <private-ipv4> --data ${data} first.`,
      );
    }
    throw error;
  }
}

const fullHelp = `Open Workspace CLI (ows) — self-hosted server, host operations, and workspace client.

Usage:
  ows <command> [options]
  ows <module> <noun> <verb> [<value> …] [--<field> <value> …]

Server & host commands (on this machine):
  ows start [--lan-https] [--data DIRECTORY] [--port PORT] [--features drive,office,… | --without chat,meet | --interactive | --answers FILE] [--roles api,collab,worker | live | gateway | search]
      Start Open Workspace (default command). Installs all built features on first run with no prompt; pass --features or --without to customize, or --interactive to choose in the terminal.
      Data lives in ~/.open-workspace (or WORKSPACE_DATA / --data); people open http://localhost:3010.
      A local installation console starts with: WORKSPACE_AUTH=local ows start --login-link.
  ows install [--data DIRECTORY] [--port PORT] [--ip PRIVATE_IPV4 | --domain DOMAIN] [--platform linux|darwin|win32] [--dry-run] [--json]
  ows service install [--user ACCOUNT] [--data DIRECTORY] [--port PORT] [--env-file FILE]
      Windows: ows service install --msi FILE | ows upgrade --msi FILE
  ows https init --ip PRIVATE_IPV4 [--extra-ip IP] [--hostname NAME] [--data DIRECTORY]
  ows https renew [--data DIRECTORY]
  ows https export --out FILE.cer|FILE.crt|FILE.mobileconfig|FILE.ps1|FILE.command|FILE.sh [--data DIRECTORY]
  ows https trust --os macos|windows|linux|ios|android [--out FILE] [--data DIRECTORY]
  ows https enroll --out FILE.svg [--format cer|crt|mobileconfig|ps1|command|sh] [--port PORT] [--data DIRECTORY]
  ows firewall rules|show|watch [--data DIRECTORY] [--port HTTPS_PORT] [--backend auto|firewalld|ufw|pf|windows] [--pf-hook open-workspace|system]
  ows backup [--to DIRECTORY] [--key-file FILE] [--mail-dir DIRECTORY]
  ows backup verify DIRECTORY [--key-file FILE]
  ows restore DIRECTORY [--key-file FILE] [--journal FILE] [--secret-key-file FILE] [--mail-dir DIRECTORY] [--apart [--address URL]]
  ows upgrade [--force] | upgrade check | upgrade [--check | --rollback | status] [--data DIRECTORY] [--backup-dir DIRECTORY] [--key-file FILE] [--mail-dir DIRECTORY] [--health-url URL] [--dry-run] [--json]
  ows license set [--data DIRECTORY] [--file FILE]
  ows admin first EMAIL [--data DIRECTORY]
  ows add mail --test [--data DIRECTORY]
  ows add chat [--organization ID] [--archive FILE.zst] [--port PORT] [--data DIRECTORY]
  ows add recorder --package FILE.tgz [--port PORT] [--data DIRECTORY]
  ows add llm --package FILE.tgz --assets DIRECTORY [--port PORT] [--data DIRECTORY]
  ows add speech --package FILE.tgz --assets DIRECTORY [--port PORT] [--data DIRECTORY]
  ows add media --package FILE.tgz --worker FILE [--port PORT] [--data DIRECTORY]

Cluster commands:
  ows cluster enable --database postgres://… --objects s3://… --bus redis://… [--url URL] [--address HOST:PORT] [--check]
  ows cluster status [--data DIRECTORY]  (or: ows status [--data DIRECTORY])
  ows init --url URL [--address HOST:PORT]
  ows token create --roles ROLES [--expires 1h] [--uses 1] | token list | token revoke ID
  ows join URL --token TOKEN --roles ROLES [--address HOST:PORT]
  ows leave | node remove ID
  ows lb nginx|haproxy [--listen 80] [--out FILE [--watch] [--reload COMMAND]]

Workspace client commands (over HTTP API, WORKSPACE_SERVER or http://127.0.0.1:3010):
  ows login [--server URL] [--scope "read write"] [--authorization-details JSON]
  ows logout | whoami [--json] | setup [<link> --name … --email … --organization … --password-stdin]
  ows capabilities [--json] | call <capability> [<json> | -] [--key KEY] [--wait [SEC] | --no-wait]
  ows <module> <noun> <verb> [<value> …] [--<field> <value> …] [--table] [--wait [SEC]] [--help]
  ows files [--json] | files upload <path> [--folder ID] [--name NAME] | files download <id> [--to PATH]
  ows sites push <folder> [--site ID] [--base N] [--upload] | sites publish [<folder>] [--site ID] [--version N]
  ows task <id> [--wait] | request wait <id> [--wait SEC] | events tail [--type TYPE] [--interval SEC] [--once]
  ows skills [list] | skills get <name> [--json]

General:
  ows help [<command>] | --help | -h     Show this help, or help for one command
  ows version | --version | -v           Show the ows version`;

const subHelp = {
  start: `Usage: ows start [--lan-https] [--data DIRECTORY] [--port PORT] [--features drive,office,… | --without chat,meet | --interactive | --answers FILE] [--yes] [--roles api,collab,worker | live | gateway | search] [--login-link]

Start the Open Workspace server and serve the bundled web application.
By default all built features are installed on first run with no interactive prompt; pass --features or --without to trim features, or --interactive to choose in the terminal.
Data lives in ~/.open-workspace (or WORKSPACE_DATA / --data); people open http://localhost:3010.
With WORKSPACE_AUTH=local, pass --login-link to print a one-time installation console sign-in link.`,
  "admin first": `Usage: ows admin first <email> [--data DIRECTORY]

Name the deployment's first administrator by verified email address (runs once when accounts are enabled).`,
  "https init": `Usage: ows https init --ip <private-ipv4> [--extra-ip <ip>] [--hostname <name>] [--data DIRECTORY]

Initialize the local HTTPS certificate authority for a private LAN IPv4 address.`,
  "https renew": `Usage: ows https renew [--data DIRECTORY]

Renew the local LAN HTTPS leaf certificate immediately. A running LAN listener reloads it automatically.`,
  "https export": `Usage: ows https export --out <FILE.cer|FILE.crt|FILE.mobileconfig|FILE.ps1|FILE.command|FILE.sh> [--data DIRECTORY]

Export the public LAN root CA certificate or OS trust helper.`,
  "https enroll": `Usage: ows https enroll --out <FILE.svg> [--format cer|crt|mobileconfig|ps1|command|sh] [--port PORT] [--data DIRECTORY]

Write a one-time phone/device enrollment QR code SVG and start a temporary LAN HTTP transfer listener.`,
  firewall: `Usage: ows firewall rules [--backend auto|ufw|firewalld|windows|pf] [--https-port 443] [--media-ports 44000-44099] [--ip IP] [--subnet CIDR] [--interface IFACE] [--json]
       ows firewall show [--data DIRECTORY] [--port HTTPS_PORT]
       ows firewall watch [--data DIRECTORY] [--port HTTPS_PORT] [--backend auto|firewalld|ufw|pf|windows] [--pf-hook open-workspace|system]

Generate firewall rules (rules), inspect ready local listeners (show), or keep scoped host firewall leases synchronized (watch).`,
  "firewall show": `Usage: ows firewall show [--data DIRECTORY] [--port HTTPS_PORT]

Inspect the enrolled LAN HTTPS address and any verified local media UDP endpoints without changing OS firewall rules.`,
  "firewall watch": `Usage: ows firewall watch [--data DIRECTORY] [--port HTTPS_PORT] [--backend auto|firewalld|ufw|pf|windows] [--pf-hook open-workspace|system]

Maintain scoped, auto-expiring host firewall rules for the enrolled LAN HTTPS port and verified local media UDP ports.`,
  "license set": `Usage: ows license set [--data DIRECTORY] [--file FILE]

Store a Univer deployment license pair (.zip with license.txt + licenseKey.txt, or .json with license and licenseKey) into <data>/license.json (mode 0600).
Pipe JSON to standard input when omitting --file.`,
  service: `Usage: ows service install [--user ACCOUNT] [--data DIRECTORY] [--port PORT] [--env-file FILE]
       Windows: ows service install --msi FILE

Install Open Workspace as a boot service (systemd on Linux, launchd on macOS, or MSI on Windows).`,
  add: `Usage: ows add mail --test [--data DIRECTORY]
       ows add chat [--organization ID] [--archive FILE.zst] [--port PORT] [--data DIRECTORY]
       ows add media --package FILE.tgz --worker FILE [--port PORT] [--data DIRECTORY]
       ows add recorder --package FILE.tgz [--port PORT] [--data DIRECTORY]
       ows add speech --package FILE.tgz --assets DIRECTORY [--port PORT] [--data DIRECTORY]
       ows add llm --package FILE.tgz --assets DIRECTORY [--port PORT] [--data DIRECTORY]

Install and enroll an optional companion service beside a single-machine Open Workspace installation.`,
  "add mail": `Usage: ows add mail --test [--data DIRECTORY] [--engine native]

Provision the local native Apache-2.0 Rust mail engine for the demonstration domain openworkspace.test.`,
  "add chat": `Usage: ows add chat [--organization ID] [--archive FILE.zst] [--port PORT] [--data DIRECTORY]

Install and enroll an optional private Tuwunel Matrix homeserver (Linux x64/ARM64; default port 6167).`,
  cluster: `Usage: ows cluster enable --database postgres://... --objects s3://... --bus redis://... [--url URL] [--address HOST:PORT] [--name NAME] [--check] [--data DIRECTORY]
       ows cluster status [--data DIRECTORY]

Enable multi-machine clustering from a stopped single-machine installation, or inspect cluster status.`,
  "cluster enable": `Usage: ows cluster enable --database postgres://... --objects s3://... --bus redis://... [--url URL] [--address HOST:PORT] [--name NAME] [--check] [--data DIRECTORY]

Migrate a stopped single-machine installation onto shared PostgreSQL, S3-compatible object storage, and Redis/Valkey, and register this machine as the first cluster node.`,
  "cluster status": `Usage: ows cluster status [--data DIRECTORY]  (or: ows status [--data DIRECTORY])

Show the cluster id, version, stores, and every joined machine's roles, address, and reachability.`,
  status: `Usage: ows status [--data DIRECTORY]  (or: ows cluster status [--data DIRECTORY])

Show the cluster id, version, stores, and every joined machine's roles, address, and reachability.
For terminal sign-in status, run: ows whoami`,
  init: `Usage: ows init --url <url> [--address <host:port>] [--name <name>] [--data DIRECTORY]

Initialize this machine as the first member of a cluster (requires shared PostgreSQL and S3 storage).`,
  token: `Usage: ows token create --roles <roles> [--expires 1h] [--uses 1] [--note <text>] [--data DIRECTORY]
       ows token list [--data DIRECTORY]
       ows token revoke <id> [--data DIRECTORY]

Create, list, or revoke cluster join tokens (owj_...).`,
  "token create": `Usage: ows token create --roles <roles> [--expires 1h] [--uses 1] [--note <text>] [--data DIRECTORY]

Create a cluster join token (shown once).`,
  "token list": `Usage: ows token list [--data DIRECTORY]

List cluster join tokens and their remaining uses and expiration.`,
  "token revoke": `Usage: ows token revoke <id> [--data DIRECTORY]

Revoke an unused cluster join token by id.`,
  join: `Usage: ows join <cluster-url> --token <owj_...> --roles <roles> [--name <name>] [--address <host:port>] [--data DIRECTORY]

Join this machine to an existing Open Workspace cluster using a join token.`,
  leave: `Usage: ows leave [--data DIRECTORY]

Drain and remove this machine from its cluster cleanly.`,
  node: `Usage: ows node remove <id> [--data DIRECTORY]

Remove a machine from the cluster roster and release its held queue tasks.`,
  "node remove": `Usage: ows node remove <id> [--data DIRECTORY]

Remove a machine from the cluster roster by node id.`,
  lb: `Usage: ows lb nginx|haproxy [--listen 80] [--out <file> [--watch] [--reload <command>] [--every 5]] [--data DIRECTORY]

Generate (or continuously update) an nginx or HAProxy load-balancer configuration from the live cluster roster.`,
};

function stripDataFlag(argv) {
  let explicit;
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--data") {
      const value = argv[++i];
      if (!value || value.startsWith("-")) throw new CliUsageError("--data needs a directory path.");
      explicit = value;
    } else if (arg.startsWith("--data=")) {
      const value = arg.slice("--data=".length);
      if (!value) throw new CliUsageError("--data needs a directory path.");
      explicit = value;
    } else {
      rest.push(arg);
    }
  }
  return { explicit, rest };
}

async function dispatch(args) {
  const [command = "start"] = args;
  const sub = args[1];

  if (command === "--help" || command === "-h" || (command === "help" && args.length === 1)) {
    console.log(fullHelp);
    return;
  }
  if (command === "help" && args.length > 1) {
    if (["help", "--help", "-h"].includes(args[1])) {
      console.log(fullHelp);
      return;
    }
    await dispatch([...args.slice(1), "--help"]);
    return;
  }
  if (command === "--version" || command === "-v" || (command === "version" && args.slice(1).every(arg => arg === "--json"))) {
    const { version } = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
    if (args.includes("--json")) console.log(JSON.stringify({ name: "ows", version }));
    else console.log(`ows ${version}`);
    return;
  }

  if (command === "start" || (command.startsWith("--") && command !== "--json")) {
    const startArgs = command === "start" ? args.slice(1) : args;
    if (wantsHelp(startArgs)) {
      console.log(command === "start" ? subHelp.start : fullHelp);
      return;
    }
    const { values } = parseOptions({
      args: startArgs,
      options: {
        data: { type: "string" }, port: { type: "string" }, roles: { type: "string" }, service: { type: "boolean" }, "login-link": { type: "boolean" }, help: { type: "boolean", short: "h" },
        "lan-https": { type: "boolean" }, features: { type: "string" }, without: { type: "string" }, interactive: { type: "boolean" }, answers: { type: "string" }, yes: { type: "boolean", short: "y" },
      },
    });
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
      if (!/^\d+$/.test(values.port) || Number(values.port) < 1 || Number(values.port) > 65535) throw new CliUsageError("Port must be between 1 and 65535.");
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
  } else if (command === "admin" && sub === "first") {
    if (wantsHelp(args.slice(2))) { console.log(subHelp["admin first"]); return; }
    const { positionals, values } = parseOptions({ args: args.slice(2), allowPositionals: true, options: { data: { type: "string" } } });
    if (positionals.length !== 1) throw new CliUsageError("Use ows admin first EMAIL [--data DIRECTORY].");
    const { installationAccountSettings } = await import("../runtime/apps/cli/src/installer.js");
    const { readConfig } = await import("../runtime/platform/server-core/src/config.js");
    const { nameFirstAdministrator } = await import("../runtime/apps/api/src/first-administrator.js");
    const config = readConfig({ ...process.env, ...installationAccountSettings(process.env), WORKSPACE_DATA: dataPath(values.data) });
    console.log(await nameFirstAdministrator(config, positionals[0]));
  } else if (command === "https" && sub === "enroll") {
    if (wantsHelp(args.slice(2))) { console.log(subHelp["https enroll"]); return; }
    const { values } = parseOptions({ args: args.slice(2), options: {
      data: { type: "string" }, out: { type: "string" }, format: { type: "string", default: "cer" }, port: { type: "string" },
    } });
    if (!values.out || extname(values.out).toLowerCase() !== ".svg") {
      throw new CliUsageError("Supply --out FILE.svg for the enrollment QR code.");
    }
    const { readLanAddress } = await import("../runtime/platform/server-core/src/tls/lan.js");
    const { shareLanEnrollment } = await import("./lan-code.mjs");
    const { openLanEnrollment } = await import("../runtime/platform/server-core/src/tls/enrollment.js");
    const data = dataPath(values.data);
    const result = await shareLanEnrollment(data, await readLanAddressSafe(data, readLanAddress), values, openLanEnrollment);
    console.log("Open the QR code on the installation computer: " + resolve(values.out) +
      "\nRetrieve the public certificate once: " + result.url +
      "\nCompare this SHA-256 fingerprint on the receiving device before granting trust: " + result.fingerprint +
      "\nCtrl+C cancels the transfer.");
  } else if (command === "https" && sub === "export") {
    if (wantsHelp(args.slice(2))) { console.log(subHelp["https export"]); return; }
    const { values } = parseOptions({ args: args.slice(2), options: { data: { type: "string" }, out: { type: "string" } } });
    if (!values.out) throw new CliUsageError("Supply --out FILE.cer, FILE.crt, FILE.mobileconfig, FILE.ps1, FILE.command or FILE.sh for the device to enroll.");
    const { readLanAddress } = await import("../runtime/platform/server-core/src/tls/lan.js");
    const { exportLanRoot } = await import("../runtime/platform/server-core/src/tls/enrollment.js");
    const data = dataPath(values.data);
    const fingerprint = await exportLanRoot(data, await readLanAddressSafe(data, readLanAddress), resolve(values.out));
    console.log("Public enrollment file: " + resolve(values.out) + "\nVerify the installation's SHA-256 fingerprint: " + fingerprint);
  } else if (command === "firewall" && (wantsHelp(args.slice(1)) && !["rules", "show", "watch"].includes(sub))) {
    console.log(subHelp.firewall);
  } else if (command === "firewall" && ["show", "watch"].includes(sub)) {
    if (wantsHelp(args.slice(2))) { console.log(subHelp[`firewall ${sub}`]); return; }
    const { values } = parseOptions({ args: args.slice(2), options: { data: { type: "string" }, port: { type: "string" }, backend: { type: "string", default: "auto" }, "pf-hook": { type: "string" } } });
    const { readLanAddress } = await import("../runtime/platform/server-core/src/tls/lan.js");
    const { readNodeFile } = await import("../runtime/platform/server-core/src/cluster/node-file.js");
    const { listenerRules, watchFirewall } = await import("./lan-firewall.mjs");
    const settings = { data: dataPath(values.data), port: Number(values.port ?? process.env.PORT ?? 3010), readAddress: d => readLanAddressSafe(d, readLanAddress), readNode: readNodeFile,
      async describe(url, secret) {
        const { mediaServiceClient } = await import("../runtime/modules/rtc/server/media-client.js");
        return mediaServiceClient({ url, secret, timeoutMs: 2000 }).call("node.describe", {});
      } };
    const current = () => listenerRules(settings);
    if (sub === "show") console.log(JSON.stringify(await current(), null, 2));
    else {
      const { selectFirewall } = await import("./firewall-host.mjs");
      const leases = await selectFirewall(values.backend, { pfHook: values["pf-hook"] });
      const stopped = new AbortController();
      process.once("SIGTERM", () => stopped.abort());
      process.once("SIGINT", () => stopped.abort());
      await watchFirewall(current, stopped.signal, () => console.error("Private firewall admission is paused. Check the enrolled address and the selected host firewall."), leases);
    }
  } else if (command === "https" && ["init", "renew"].includes(sub)) {
    if (wantsHelp(args.slice(2))) { console.log(subHelp[`https ${sub}`]); return; }
    const { values } = parseOptions({
      args: args.slice(2),
      options: {
        data: { type: "string" },
        ...(sub === "init" ? { ip: { type: "string" }, "extra-ip": { type: "string", multiple: true }, hostname: { type: "string", multiple: true } } : {}),
      },
    });
    if (sub === "init" && !values.ip) throw new CliUsageError("Supply --ip with the workspace's private IPv4 address.");
    const data = dataPath(values.data);
    const { initializeLanHttps, readLanAddress, renewLanHttps } = await import("../runtime/platform/server-core/src/tls/lan.js");
    if (sub === "init") {
      const splitValues = list => (list ?? []).flatMap(entry => entry.split(",").map(part => part.trim()).filter(Boolean));
      const extraIps = splitValues(values["extra-ip"]);
      const hostnames = splitValues(values.hostname);
      const { directory, fingerprint } = await initializeLanHttps(data, values.ip, Date.now(), {
        ...(extraIps.length ? { extraIps } : {}),
        ...(hostnames.length ? { hostnames } : {}),
      });
      console.log("Public certificate: " + join(directory, "root.pem") + "\nSHA-256: " + fingerprint + "\nServer certificate and key: " + join(directory, "server.pem"));
    } else {
      await readLanAddressSafe(data, readLanAddress);
      await renewLanHttps(data);
      console.log("Local HTTPS certificate renewed. A running LAN listener reloads it automatically.");
    }
  } else if (command === "license" && sub === "set") {
    if (wantsHelp(args.slice(2))) { console.log(subHelp["license set"]); return; }
    const { values } = parseOptions({ args: args.slice(2), options: { data: { type: "string" }, file: { type: "string" } } });
    if (!values.file && process.stdin.isTTY) throw new CliUsageError("Supply --file FILE (.zip or .json) or pipe the license JSON to standard input.");
    const input = values.file ? await readFile(values.file) : await new Response(process.stdin).text();
    await saveLicense(dataPath(values.data), input);
    console.log("Deployment license stored. Restart the workspace server to apply it.");
  } else if (command === "service") {
    if (wantsHelp(args.slice(1))) { console.log(subHelp.service); return; }
    if (sub !== "install") throw new CliUsageError(subHelp.service);
    if (process.platform === "win32") {
      const { values } = parseOptions({ args: args.slice(2), options: { msi: { type: "string" } } });
      const restart = await installWindowsMsi(values.msi);
      console.log(restart ? "Windows Installer completed. Restart the machine to finish the update." : "Windows Installer completed.");
      if (restart) process.exitCode = 3010;
      return;
    }
    const { values } = parseOptions({ args: args.slice(2), options: {
      data: { type: "string" }, user: { type: "string" }, port: { type: "string" }, "env-file": { type: "string" },
    } });
    const data = values.data ?? process.env.WORKSPACE_DATA;
    await manageService("install", {
      package: root, data: data ? resolve(data) : undefined, user: values.user, port: values.port,
      envFile: values["env-file"] && resolve(values["env-file"]),
    });
    console.log("Open Workspace service installed.");
  } else if (process.platform === "win32" && command === "upgrade" && args.some(arg => arg === "--msi" || arg.startsWith("--msi="))) {
    const { values } = parseOptions({ args: args.slice(1), options: { msi: { type: "string" } } });
    const restart = await installWindowsMsi(values.msi);
    console.log(restart ? "Windows Installer completed. Restart the machine to finish the update." : "Windows Installer completed.");
    if (restart) process.exitCode = 3010;
  } else if (command === "add" && Object.hasOwn(localServices, sub)) {
    const role = sub;
    if (wantsHelp(args.slice(2))) {
      console.log(`Usage: ows add ${role} --package FILE.tgz${role === "media" ? " --worker FILE" : (role === "speech" || role === "llm") ? " --assets DIRECTORY" : ""} [--port PORT] [--data DIRECTORY]\n\nInstall and enroll the optional local ${role} companion service (default port ${localServices[role].port}).`);
      return;
    }
    const { values } = parseOptions({ args: args.slice(2), options: { data: { type: "string" }, package: { type: "string" }, port: { type: "string" },
      ...(role === "media" && { worker: { type: "string" } }),
      ...((role === "speech" || role === "llm") && { assets: { type: "string" } }),
    } });
    const port = Number(values.port ?? localServices[role].port);
    if ((values.port && !/^\d+$/.test(values.port)) || !Number.isInteger(port) || port < 1 || port > 65535) throw new CliUsageError("The " + role + " port must be between 1 and 65535.");
    const data = dataPath(values.data);
    const { version } = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
    const { readConfig } = await import("../runtime/platform/server-core/src/config.js");
    const { enrollLocalService } = await import("../runtime/apps/api/src/cluster-cli.js");
    await loadLicense(data, process.env);
    await installLocalService({ data, role, archive: values.package, version, worker: values.worker, assets: values.assets });
    await enrollLocalService(readConfig({ ...process.env, WORKSPACE_DATA: data }), role, port);
    console.log("The " + role + " service is installed and enrolled. Start or restart the workspace to run it.");
    if (role === "speech" || role === "llm") console.log("In Admin, add a private OpenAI-compatible connection at http://127.0.0.1:" + port + "/v1 using the key in " + join(data, "services", role, "provider.key") + ".");
  } else if (command === "add" && sub === "chat") {
    if (wantsHelp(args.slice(2))) { console.log(subHelp["add chat"]); return; }
    const { values } = parseOptions({ args: args.slice(2), options: {
      data: { type: "string" }, port: { type: "string" }, archive: { type: "string" }, organization: { type: "string" },
    } });
    const port = Number(values.port ?? 6167);
    if ((values.port && !/^\d+$/.test(values.port)) || !Number.isInteger(port) || port < 1 || port > 65535) throw new CliUsageError("The Chat port must be between 1 and 65535.");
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
  } else if (command === "add" && sub === "mail") {
    if (wantsHelp(args.slice(2))) { console.log(subHelp["add mail"]); return; }
    const { values } = parseOptions({ args: args.slice(2), options: { data: { type: "string" }, test: { type: "boolean" }, engine: { type: "string" } } });
    if (!values.test) throw new CliUsageError("Only the local test can be added on this machine for now: ows add mail --test. Connect a mail server of your own in Admin › Apps › Mail.");
    if (values.engine && values.engine !== "native") {
      throw new CliUsageError("Only the native mail engine (--engine native) is supported.");
    }
    await addMailTest({ data: dataPath(values.data), ...(values.engine ? { engine: values.engine } : {}) });
  } else if (command === "add") {
    if (wantsHelp(args.slice(1))) { console.log(subHelp.add); return; }
    throw new CliUsageError(subHelp.add);
  } else if (["cluster", "init", "token", "join", "leave", "node", "status", "lb"].includes(command)) {
    // The cluster's commands (N2): they act on this machine's data directory, the default one unless --data or WORKSPACE_DATA says.
    const { explicit, rest } = stripDataFlag(args);
    if (wantsHelp(rest.slice(1))) {
      const subCommand = rest[1] && !rest[1].startsWith("-") ? `${command} ${rest[1]}` : command;
      console.log(subHelp[subCommand] ?? subHelp[command]);
      return;
    }
    process.env.WORKSPACE_DATA = dataPath(explicit);
    await loadLicense(process.env.WORKSPACE_DATA, process.env);
    const { main } = await import("../runtime/apps/api/src/cluster-cli.js");
    process.exitCode = await main(rest);
  } else if (command === "upgrade") {
    const { values, positionals } = parseOptions({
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
            await manageService("upgrade", { package: "@universpace/ows@latest" }, host);
            return JSON.parse(await readFile(join(host.directory, "current/node_modules/@universpace/ows/package.json"), "utf8")).version;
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
}

try {
  await dispatch(process.argv.slice(2));
} catch (error) {
  if (error instanceof CliNotConfiguredError) {
    console.error(error.hint ? `${error.message}\nhint: ${error.hint}` : error.message);
    process.exitCode = 11;
  } else if (error instanceof CliUsageError) {
    console.error(error.message);
    process.exitCode = 2;
  } else {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
