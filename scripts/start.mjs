// `pnpm start`: one-command startup for Open Workspace.
// Builds the web app automatically when `dist/index.html` is missing, defaults to multi-user
// accounts mode with an embedded worker and automatic free-port selection, respects existing
// environment / `.env.local` settings, and prints one clean startup summary box.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { createServer } from "node:net";
import { join, relative, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import { writeModuleLists } from "./modules.mjs";

const DEFAULT_PORT_START = 3010;
const DEFAULT_PORT_END = 3030;
const ANSI_PATTERN = /\x1b\[[0-9;]*[A-Za-z]/g;

/** Removes ANSI escape codes from terminal output so log lines match reliably. */
export function stripAnsi(text) {
  return String(text).replace(ANSI_PATTERN, "");
}

/** Parses `.env.local` (or any dotenv file) without failing when it does not exist. */
export function readEnvFile(filePath) {
  if (!existsSync(filePath)) return {};
  return { ...parseEnv(readFileSync(filePath, "utf8")) };
}

/** Creates a timestamped fresh data directory path inside `baseData` (default `.data`). */
export function freshDataDir(baseData = ".data", now = new Date()) {
  const stamp = now.toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
  return join(baseData, `fresh-${stamp}`);
}

/** Ensures a fresh data directory path is unique on disk when invoked multiple times in a second. */
function uniqueFreshDir(root, baseData = ".data") {
  const base = freshDataDir(baseData);
  let candidate = base;
  let suffix = 1;
  while (existsSync(resolve(root, candidate))) {
    candidate = `${base}-${suffix++}`;
  }
  return candidate;
}

/** Parses a port number string and throws a clear error when invalid. */
export function parsePort(raw, flag = "--port") {
  if (raw === undefined || raw === "" || !/^\d+$/.test(String(raw))) {
    throw new Error(`${flag} must be a port number between 1 and 65535.`);
  }
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > 65535) {
    throw new Error(`${flag} must be a port number between 1 and 65535.`);
  }
  return value;
}

/** Parses command-line arguments for `scripts/start.mjs`. */
export function parseStartArgs(argv = []) {
  const result = {
    help: false,
    dev: false,
    fresh: false,
    local: false,
    accounts: false,
    open: false,
    build: false,
    port: undefined,
    devArgs: [],
  };

  // Detect `--dev` first so Vite-specific options can pass through regardless of flag order.
  const isDev = argv.includes("--dev");
  result.dev = isDev;

  const unknown = [];
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === "--") continue;
    if (arg === "--dev") continue;
    if (arg === "--help" || arg === "-h") {
      result.help = true;
      continue;
    }

    if (isDev) {
      result.devArgs.push(arg);
    }

    if (arg === "--fresh") {
      result.fresh = true;
    } else if (arg === "--local") {
      result.local = true;
    } else if (arg === "--accounts") {
      result.accounts = true;
    } else if (arg === "--open") {
      result.open = true;
    } else if (arg === "--build") {
      result.build = true;
    } else if (arg === "--port" || arg === "-p") {
      const next = argv[++index];
      if (isDev && next !== undefined) result.devArgs.push(next);
      result.port = parsePort(next, arg);
    } else if (arg.startsWith("--port=")) {
      result.port = parsePort(arg.slice("--port=".length), "--port");
    } else if (!isDev) {
      unknown.push(arg);
    }
  }

  if (result.local && result.accounts) {
    throw new Error("Choose either --local or --accounts, not both.");
  }
  if (!result.help && unknown.length) {
    throw new Error(`Unknown option: ${unknown[0]}. Run \`pnpm start --help\` for usage.`);
  }
  return result;
}

/** Resolves the default URL host for a listening bind address. */
function urlHostOf(host) {
  if (!host || host === "0.0.0.0" || host === "::") return "127.0.0.1";
  if (host.includes(":") && !host.startsWith("[")) return `[${host}]`;
  return host;
}

/**
 * Resolves the child environment and display summary for `pnpm start`.
 * Never overrides non-empty values already set in `env` or `envFile` unless an explicit CLI flag forces it.
 */
export function resolveStartEnv({
  args = {},
  env = {},
  envFile = {},
  port,
  root,
  freshDir,
} = {}) {
  const valueFrom = (source, key) => {
    const raw = source?.[key];
    if (typeof raw !== "string") return undefined;
    const trimmed = raw.trim();
    return trimmed ? trimmed : undefined;
  };
  const defined = (key) => valueFrom(env, key) ?? valueFrom(envFile, key);
  const childEnv = { ...env };

  const host = defined("HOST") ?? "127.0.0.1";
  const envPort = defined("PORT");
  const portPinned = args.port !== undefined || envPort !== undefined;
  let resolvedPort;
  if (args.port !== undefined) {
    resolvedPort = args.port;
    childEnv.PORT = String(resolvedPort);
  } else if (envPort !== undefined) {
    resolvedPort = parsePort(envPort, "PORT");
  } else {
    resolvedPort = port ?? DEFAULT_PORT_START;
    childEnv.PORT = String(resolvedPort);
  }

  // `WORKSPACE_AUTH` accepts "local", "accounts", or "oidc" (platform/server-core/src/config.ts).
  let auth;
  if (args.local) {
    auth = "local";
    childEnv.WORKSPACE_AUTH = "local";
  } else if (args.accounts) {
    auth = "accounts";
    childEnv.WORKSPACE_AUTH = "accounts";
  } else {
    const existingAuth = defined("WORKSPACE_AUTH");
    if (existingAuth) {
      auth = existingAuth;
    } else {
      auth = "accounts";
      childEnv.WORKSPACE_AUTH = "accounts";
    }
  }

  // Only default `WORKSPACE_WORKER` when neither it nor `WORKSPACE_ROLES` is configured,
  // because `config.ts` rejects a `WORKSPACE_WORKER` value that disagrees with `WORKSPACE_ROLES`.
  if (!defined("WORKSPACE_WORKER") && !defined("WORKSPACE_ROLES")) {
    childEnv.WORKSPACE_WORKER = "embedded";
  }

  let data;
  if (args.fresh) {
    data = freshDir ?? freshDataDir(".data");
    childEnv.WORKSPACE_DATA = data;
  } else {
    const existingData = defined("WORKSPACE_DATA");
    if (existingData) {
      data = existingData;
    } else {
      data = ".data";
      childEnv.WORKSPACE_DATA = ".data";
    }
  }

  const existingUrl = defined("WORKSPACE_URL");
  let url;
  if (existingUrl) {
    url = existingUrl;
  } else {
    url = `http://${urlHostOf(host)}:${resolvedPort}`;
    childEnv.WORKSPACE_URL = url;
  }

  const existingWebRoot = defined("WORKSPACE_WEB_ROOT");
  let webRoot = existingWebRoot;
  if (!existingWebRoot && root) {
    webRoot = resolve(root, "dist");
    childEnv.WORKSPACE_WEB_ROOT = webRoot;
  }

  const database = defined("WORKSPACE_DATABASE") ?? "sqlite";

  return {
    env: childEnv,
    summary: {
      host,
      port: resolvedPort,
      url,
      auth,
      database,
      data,
      webRoot,
      portPinned,
    },
  };
}

/** Rewrites the scheme/host/port origin of `rawUrl` to match `targetOrigin`, preserving path, query, and hash. */
export function rewriteOriginUrl(rawUrl, targetOrigin) {
  if (!rawUrl || !targetOrigin) return rawUrl;
  try {
    const parsed = new URL(rawUrl);
    const target = new URL(targetOrigin);
    return `${target.origin}${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return rawUrl;
  }
}

/** Extracts the one-time setup URL from a workspace server stdout line, if present. */
export function extractSetupUrl(line) {
  const clean = stripAnsi(line).trim();
  const match = /^Set up the workspace:\s*(https?:\/\/\S+)/.exec(clean);
  return match?.[1];
}

/** Extracts Vite's local URL from a Vite stdout line, if present. */
export function extractViteLocalUrl(line) {
  const clean = stripAnsi(line);
  const match = /\bLocal:\s+(https?:\/\/[^\s]+)/.exec(clean);
  return match?.[1];
}

/** Formats the concise mode label shown in the startup banner. */
function formatMode({ auth = "accounts", database = "sqlite", data = ".data" }) {
  const authLabel = auth === "accounts"
    ? "accounts (multi-user)"
    : auth === "local"
      ? "local (single-user)"
      : auth === "oidc"
        ? "oidc (SSO)"
        : auth;
  const storeLabel = database === "postgres" ? "PostgreSQL" : `SQLite (${data})`;
  return `${authLabel} · ${storeLabel}`;
}

/** Formats the uncluttered startup summary box printed once the server is ready. */
export function formatBanner({ url, setupUrl, auth = "accounts", database = "sqlite", data = ".data" }) {
  const rule = "=".repeat(60);
  const lines = [
    rule,
    "  Open Workspace is ready",
    `  URL:        ${url}`,
    ...(setupUrl ? [`  Setup link: ${setupUrl}`] : []),
    `  Mode:       ${formatMode({ auth, database, data })}`,
    "  Stop:       Press Ctrl+C",
    rule,
  ];
  return lines.join("\n");
}

/** Formats the concise `--help` usage message for `pnpm start`. */
export function formatHelp() {
  return [
    "Usage: pnpm start [options]",
    "",
    "  (default)        Build if needed and start Open Workspace (multi-user accounts)",
    "  --fresh          Use a clean temporary data directory under .data/fresh-*",
    "  --local          Start in single-user local mode without accounts",
    "  --accounts       Force multi-user accounts mode (WORKSPACE_AUTH=accounts)",
    "  --port <number>  Pin a listening port (default: first free in 3010-3030)",
    "  --open           Open the setup link or workspace URL in your browser",
    "  --build          Force rebuilding the web app before starting",
    "  --dev            Run Vite + API dev servers via scripts/dev.mjs",
    "  --help, -h       Show this help message",
  ].join("\n");
}

/** Returns the OS command and arguments to open `url` in the default browser. */
export function browserOpenCommand(url, platform = process.platform) {
  if (platform === "darwin") return { command: "open", args: [url] };
  if (platform === "win32") return { command: "cmd", args: ["/c", "start", "", url] };
  return { command: "xdg-open", args: [url] };
}

/** Launches `url` in the OS default browser without blocking or crashing headless shells. */
export function openInBrowser(url, platform = process.platform) {
  const { command, args } = browserOpenCommand(url, platform);
  try {
    const child = spawn(command, args, { detached: true, stdio: "ignore" });
    child.on("error", () => {});
    child.unref();
  } catch {
    // Ignore browser launch failures on headless systems.
  }
}

/** Probes `start..end` on `host` and returns the first free TCP port. */
export async function findFreePort(start = DEFAULT_PORT_START, end = DEFAULT_PORT_END, host = "127.0.0.1") {
  for (let port = start; port <= end; port++) {
    const free = await new Promise((resolvePort) => {
      const probe = createServer();
      probe.unref();
      probe.once("error", () => resolvePort(false));
      probe.once("listening", () => probe.close(() => resolvePort(true)));
      probe.listen(port, host);
    });
    if (free) return port;
  }
  throw new Error(`No free port found between ${start} and ${end} on ${host}. Free a port or pass --port <number>.`);
}

/** Runs `pnpm <args>` cross-platform and resolves when the command exits with code 0. */
function runPnpm(args, { cwd }) {
  return new Promise((resolveRun, rejectRun) => {
    const execPath = process.env.npm_execpath;
    const isJsExec = Boolean(execPath && /\.(c|m)?js$/i.test(execPath));
    const child = isJsExec
      ? spawn(process.execPath, [execPath, ...args], { cwd, stdio: "inherit" })
      : spawn(process.platform === "win32" ? "pnpm.cmd" : "pnpm", args, { cwd, stdio: "inherit", shell: process.platform === "win32" });
    child.once("error", rejectRun);
    child.once("exit", (code, signal) => {
      if (code === 0) resolveRun();
      else rejectRun(new Error(`pnpm ${args.join(" ")} failed${signal ? ` (${signal})` : ` with exit code ${code ?? 1}`}.`));
    });
  });
}

function isSuppressedServerLine(line) {
  const clean = stripAnsi(line).trim();
  return clean.startsWith("Workspace server is running at ")
    || clean.startsWith("Set up the workspace:")
    || clean.startsWith("The link works once, within 24 hours.");
}

async function main() {
  const root = fileURLToPath(new URL("..", import.meta.url));
  let args;
  try {
    args = parseStartArgs(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }

  if (args.help) {
    console.log(formatHelp());
    return;
  }

  if (args.dev) {
    const devScript = fileURLToPath(new URL("./dev.mjs", import.meta.url));
    const child = spawn(process.execPath, [devScript, ...args.devArgs], { cwd: root, stdio: "inherit" });
    for (const signal of ["SIGINT", "SIGTERM"]) {
      process.on(signal, () => child.kill(signal));
    }
    child.on("exit", (code, signal) => {
      process.exit(signal ? 0 : (code ?? 0));
    });
    return;
  }

  writeModuleLists(root, { quiet: true, mode: "production" });

  const envFile = readEnvFile(join(root, ".env.local"));
  const customWebRoot = process.env.WORKSPACE_WEB_ROOT?.trim() || envFile.WORKSPACE_WEB_ROOT?.trim();
  const distIndex = join(root, "dist", "index.html");
  if (args.build || (!customWebRoot && !existsSync(distIndex))) {
    console.log("Building workspace web app...");
    await runPnpm(["build"], { cwd: root });
    // Ensure production module lists stay synchronized after build.
    writeModuleLists(root, { quiet: true, mode: "production" });
  }

  const host = process.env.HOST?.trim() || envFile.HOST?.trim() || "127.0.0.1";
  const envPort = process.env.PORT?.trim() || envFile.PORT?.trim();
  const probedPort = args.port === undefined && !envPort
    ? await findFreePort(DEFAULT_PORT_START, DEFAULT_PORT_END, host)
    : undefined;
  const freshDir = args.fresh ? uniqueFreshDir(root, ".data") : undefined;
  if (freshDir) mkdirSync(resolve(root, freshDir), { recursive: true });

  const { env: childEnv, summary } = resolveStartEnv({
    args,
    env: process.env,
    envFile,
    port: probedPort,
    root,
    freshDir,
  });

  const displayData = summary.data.startsWith(root)
    ? (relative(root, summary.data) || ".")
    : summary.data;

  const server = spawn(
    process.execPath,
    ["--env-file-if-exists=.env.local", "--experimental-strip-types", "apps/api/src/main.ts"],
    { cwd: root, env: childEnv, stdio: ["inherit", "pipe", "inherit", "ipc"] },
  );

  let ready = false;
  let bannerPrinted = false;
  let setupUrl;
  let bannerTimer;

  const printBanner = () => {
    if (bannerPrinted) return;
    bannerPrinted = true;
    if (bannerTimer) clearTimeout(bannerTimer);
    console.log(`\n${formatBanner({ ...summary, data: displayData, setupUrl })}\n`);
    if (args.open) {
      openInBrowser(setupUrl ?? summary.url);
    }
  };

  const scheduleBanner = (delayMs) => {
    if (bannerPrinted) return;
    if (bannerTimer) clearTimeout(bannerTimer);
    bannerTimer = setTimeout(printBanner, delayMs);
  };

  const stdoutLines = createInterface({ input: server.stdout });
  stdoutLines.on("line", (line) => {
    const found = extractSetupUrl(line);
    if (found) {
      setupUrl = found;
      if (bannerPrinted) {
        console.log(`  Setup link: ${setupUrl}`);
      } else if (ready) {
        // Let any remaining synchronous notes from `server.notes()` flush before printing the box.
        scheduleBanner(30);
      }
      return;
    }
    if (isSuppressedServerLine(line)) return;
    console.log(line);
  });

  server.once("message", (message) => {
    if (message !== "ready") return;
    ready = true;
    if (setupUrl) {
      scheduleBanner(30);
    } else {
      // `apps/api/src/main.ts` prints `await server.notes()` right after signaling "ready".
      scheduleBanner(summary.auth === "accounts" ? 600 : 80);
    }
  });

  let closing = false;
  let forceExitTimer;
  const shutdown = (signal) => {
    if (closing) return;
    closing = true;
    if (bannerTimer) clearTimeout(bannerTimer);
    server.kill(signal);
    forceExitTimer = setTimeout(() => process.exit(0), 10_000);
    forceExitTimer.unref();
  };
  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.on(signal, () => shutdown(signal));
  }

  server.on("exit", (code) => {
    if (bannerTimer) clearTimeout(bannerTimer);
    if (forceExitTimer) clearTimeout(forceExitTimer);
    stdoutLines.close();
    process.exit(closing ? 0 : (code ?? 1));
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
