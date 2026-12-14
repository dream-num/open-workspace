// Unified `pnpm ows` entry point for source checkouts.
// Mirrors the installed `ows` CLI across workspace HTTP commands, host operations,
// server startup, and cluster management so commands stay consistent before and after packaging.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { writeModuleLists } from "./modules.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const wantsHelp = (list) => list.includes("--help") || list.includes("-h");

export function owsVersion(repoRoot = root) {
  const manifest = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8"));
  return manifest.version ?? "0.0.0";
}

export const owsHelp = `Open Workspace CLI (ows) — source checkout runner (pnpm ows).

Usage:
  pnpm ows <command> [options]
  pnpm ows <module> <noun> <verb> [<value> …] [--<field> <value> …]

Workspace commands (HTTP API, WORKSPACE_SERVER or http://127.0.0.1:3010):
  login [--server <url>] [--scope "read write"] [--authorization-details <json>]
  logout                          Revoke this terminal's sign-in and clear local credentials
  status | whoami [--json]        Show current sign-in, scopes, and terminal trust status
  setup [<link> --name … --email … --organization … --password-stdin]
                                  Complete first-run admin setup or list remaining setup steps
  capabilities [--json]           List HTTP capabilities available to the current caller
  call <capability> [<json> | -] [--key <key>] [--wait [<sec>] | --no-wait]
  <module> <noun> <verb> [<value> …] [--<field> <value> …] [--table] [--wait [<sec>]] [--help]
                                  Run any capability directly (for example: drive file list --table)
  files [--json] | files upload <path> [--folder <id>] [--name <name>] | files download <id> [--to <path>]
  sites push [<folder>] [--site <id>] [--base <n>] [--upload]
  sites publish [<folder>] [--site <id>] [--version <n>]
  task <id> [--wait] | request wait <id> [--wait <sec>]
  events tail [--type <type>] [--interval <sec>] [--once]
  skills [list] | skills get <name> [--json]

Server & host operations (on this machine):
  start [--https] [--ip <ipv4>] [--trust] [--fresh] [--local] [--port <port>] [--only <list> | --without <list>] [--minimal] [--dev] [--open]
                                  Build if needed and start Open Workspace locally (same as pnpm start)
  install [--data <dir>] [--port <port>] [--ip <ipv4> | --domain <fqdn>] [--platform linux|darwin|win32] [--dry-run] [--json]
  https init|renew|export|trust|enroll [options]
  firewall [rules|show] [--backend auto|ufw|firewalld|windows|pf] [--https-port 443] [--media-ports 44000-44099]
  backup [--to <dir>] [--key-file <file>] [--mail-dir <dir>]
  backup verify <dir> [--key-file <file>]
  restore <dir> [--key-file <file>] [--journal <file>] [--secret-key-file <file>] [--mail-dir <dir>] [--apart [--address <url>]]
  upgrade [--check | --rollback | status] [--data <dir>] [--backup-dir <dir>] [--key-file <file>] [--mail-dir <dir>] [--health-url <url>] [--dry-run] [--json]
  license set [--data <dir>] [--file <file>]
  admin first <email> [--data <dir>]
  account recover <email> [--data <dir>]
  add mail --test [--data <dir>]
  service install                 Requires the built @universpace/ows package (run "pnpm ows install --dry-run" to preview)

Cluster commands:
  cluster enable --database postgres://… --objects s3://… --bus redis://… [--url <url>] [--address <host:port>] [--check]
  cluster status [--data <dir>]
  init --url <url> [--address <host:port>] [--name <name>]
  token create --roles <roles> [--expires 1h] [--uses 1] | token list | token revoke <id>
  join <url> --token <owj_…> --roles <roles> [--address <host:port>] [--data <dir>]
  leave | node remove <id> | lb nginx|haproxy [--listen 80] [--out <file> [--watch] [--reload <cmd>]]

General:
  help [<command>] | --help | -h  Show this help, or help for a specific command
  version | --version | -v        Show the ows CLI version

Examples:
  pnpm ows start --fresh --open
  pnpm ows login --server http://localhost:3010
  pnpm ows drive file list --table
  pnpm ows drive --help
  pnpm ows firewall rules --backend auto`;

const sourceSubHelp = {
  account: `Usage: pnpm ows account recover <email> [--data <directory>]

Print a one-time 24-hour recovery link for an owner or deployment administrator account (WORKSPACE_AUTH=accounts).`,
  add: `Usage: pnpm ows add mail --test [--data <directory>] [--engine native]

Provision the local native Apache-2.0 Rust mail engine for the demonstration domain openworkspace.test.

Other companion services (chat, media, recorder, speech, llm) are enrolled on packaged @universpace/ows installations.
In a source checkout, \`pnpm ows start\` auto-manages built-in Chat and local Meet media/covers companions automatically.`,
  "add mail": `Usage: pnpm ows add mail --test [--data <directory>] [--engine native]

Provision the local native Apache-2.0 Rust mail engine for the demonstration domain openworkspace.test.`,
  service: `Usage: ows service install [--user <account>] [--data <directory>] [--port <port>] [--env-file <file>]

Installing a system boot service (systemd / launchd / Windows MSI) runs from the packaged @universpace/ows server bundle:
  pnpm build && pnpm --filter @universpace/ows run build

To preview or generate service unit files from a source checkout, run:
  pnpm ows install --dry-run --data <directory> --port 3010`,
};

const CLUSTER_COMMANDS = new Set(["cluster", "init", "token", "join", "leave", "node", "lb"]);
const PACKAGED_ADD_ROLES = new Set(["chat", "media", "recorder", "speech", "llm"]);

function stripDataFlag(argv) {
  let explicit;
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--data") {
      const value = argv[++i];
      if (!value || value.startsWith("-")) {
        return { error: "--data needs a directory path." };
      }
      explicit = value;
    } else if (arg.startsWith("--data=")) {
      const value = arg.slice("--data=".length);
      if (!value) {
        return { error: "--data needs a directory path." };
      }
      explicit = value;
    } else {
      rest.push(arg);
    }
  }
  return { explicit, rest };
}

function runNode(nodeArgs, { env = process.env, withEnvFile = false } = {}) {
  const envFile = join(root, ".env.local");
  const fullArgs = [
    ...(withEnvFile && existsSync(envFile) ? [`--env-file-if-exists=${envFile}`] : []),
    ...nodeArgs,
  ];
  const result = spawnSync(process.execPath, fullArgs, {
    cwd: process.cwd(),
    env,
    stdio: "inherit",
  });
  if (result.error) {
    console.error(result.error.message);
    return 1;
  }
  return result.status ?? 1;
}

function ensureServerModules() {
  if (!existsSync(join(root, "apps/api/src/modules.ts"))) {
    writeModuleLists(root, { quiet: true });
  }
}

export async function runOws(rawArgs) {
  const args = rawArgs[0] === "--" ? rawArgs.slice(1) : [...rawArgs];
  const [command, sub] = args;

  if (!command || command === "--help" || command === "-h" || (command === "help" && args.length === 1)) {
    console.log(owsHelp);
    return 0;
  }
  if (command === "help" && args.length > 1) {
    if (["help", "--help", "-h"].includes(args[1])) {
      console.log(owsHelp);
      return 0;
    }
    return await runOws([...args.slice(1), "--help"]);
  }
  if (command === "--version" || command === "-v" || (command === "version" && args.length === 1)) {
    const ver = owsVersion(root);
    if (args.includes("--json")) console.log(JSON.stringify({ name: "ows", version: ver }));
    else console.log(`ows ${ver}`);
    return 0;
  }

  if (command === "start") {
    return runNode([join(root, "scripts/start.mjs"), ...args.slice(1)]);
  }

  if (command === "admin" && sub === "first") {
    ensureServerModules();
    return runNode(
      ["--experimental-strip-types", "--no-warnings=ExperimentalWarning", join(root, "apps/api/src/first-administrator.ts"), ...args.slice(2)],
      { withEnvFile: !wantsHelp(args.slice(2)) },
    );
  }

  if (command === "account") {
    if (wantsHelp(args.slice(1))) {
      console.log(sourceSubHelp.account);
      return 0;
    }
    if (sub !== "recover") {
      console.error(sourceSubHelp.account);
      return 2;
    }
    ensureServerModules();
    return runNode(
      ["--experimental-strip-types", "--no-warnings=ExperimentalWarning", join(root, "apps/api/src/recover-account.ts"), ...args.slice(2)],
      { withEnvFile: !wantsHelp(args.slice(2)) },
    );
  }

  if (CLUSTER_COMMANDS.has(command)) {
    const parsed = stripDataFlag(args);
    if (parsed.error) {
      console.error(parsed.error);
      return 2;
    }
    const env = { ...process.env };
    if (parsed.explicit) env.WORKSPACE_DATA = resolve(parsed.explicit);
    ensureServerModules();
    return runNode(
      ["--experimental-strip-types", "--no-warnings=ExperimentalWarning", join(root, "apps/api/src/cluster-cli.ts"), ...parsed.rest],
      { env, withEnvFile: !wantsHelp(parsed.rest) },
    );
  }

  if (command === "add") {
    if (!sub || (wantsHelp(args.slice(1)) && sub !== "mail" && !PACKAGED_ADD_ROLES.has(sub))) {
      if (wantsHelp(args.slice(1))) {
        console.log(sourceSubHelp.add);
        return 0;
      }
      console.error(sourceSubHelp.add);
      return 2;
    }
    if (sub === "mail") {
      if (wantsHelp(args.slice(2))) {
        console.log(sourceSubHelp["add mail"]);
        return 0;
      }
      try {
        const { values } = parseArgs({
          args: args.slice(2),
          options: { data: { type: "string" }, test: { type: "boolean" }, engine: { type: "string" } },
        });
        if (!values.test) {
          console.error("Only the local test can be added on this machine for now: pnpm ows add mail --test. Connect a mail server of your own in Admin › Apps › Mail.");
          return 2;
        }
        if (values.engine && values.engine !== "native") {
          console.error("Only the native mail engine (--engine native) is supported.");
          return 2;
        }
        const { addMailTest } = await import(join(root, "apps/server/bin/mail.mjs"));
        const data = resolve(values.data ?? process.env.WORKSPACE_DATA ?? ".data");
        await addMailTest({ data, ...(values.engine ? { engine: values.engine } : {}) });
        return 0;
      } catch (error) {
        const isParse = error instanceof Error && error.code?.startsWith("ERR_PARSE_ARGS_");
        console.error(error instanceof Error ? error.message : String(error));
        return isParse ? 2 : 1;
      }
    }
    if (PACKAGED_ADD_ROLES.has(sub)) {
      if (wantsHelp(args.slice(2))) {
        console.log(`Usage: ows add ${sub} [options]\n\nEnrolls the optional ${sub} companion service on a packaged @universpace/ows server installation.\nBuild the package with \`pnpm build && pnpm --filter @universpace/ows run build\`, or run \`pnpm ows start\` in a source checkout.`);
        return 0;
      }
      console.error(`"ows add ${sub}" enrolls a packaged companion service in an installed @universpace/ows deployment.\nBuild the server package with "pnpm build && pnpm --filter @universpace/ows run build", or use "pnpm ows start" in a source checkout.`);
      return 2;
    }
    console.error(`Unknown target "add ${sub}".\n\n${sourceSubHelp.add}`);
    return 2;
  }

  if (command === "service") {
    if (wantsHelp(args.slice(1))) {
      console.log(sourceSubHelp.service);
      return 0;
    }
    console.error(sourceSubHelp.service);
    return 2;
  }

  // All remaining commands (workspace HTTP capabilities, login/logout/status/whoami/setup/files/sites/skills/events,
  // backup/restore, install/https/firewall/upgrade/license) run through apps/cli/src/main.ts.
  const hostNeedsEnv = ["backup", "restore", "upgrade"].includes(command) && !wantsHelp(args.slice(1));
  return runNode(
    ["--experimental-strip-types", "--no-warnings=ExperimentalWarning", join(root, "apps/cli/src/main.ts"), ...args],
    { withEnvFile: hostNeedsEnv },
  );
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await runOws(process.argv.slice(2));
}
