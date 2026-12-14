// `pnpm dev`: the workspace server and the Vite dev server together, so one command gives the whole app.
// Without the workspace server the page still works, but Office import and export and file covers are off, and
// Vite logs "http proxy error … ECONNREFUSED 127.0.0.1:3010" each time the page asks whether the server is there.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { shouldStartCoversCompanion, startLocalCoversCompanion } from "./covers.mjs";
import { writeModuleLists } from "./modules.mjs";
import {
  extractSetupUrl,
  extractViteLocalUrl,
  freshDataDir,
  openInBrowser,
  parsePort,
  readEnvFile,
  rewriteOriginUrl,
} from "./start.mjs";

const DEFAULT_VITE_PORT = 5173;

export function formatDevHelp() {
  return [
    "Usage: pnpm dev [options] [vite options]",
    "",
    "Starts the workspace API server and Vite dev server together with hot reload.",
    "",
    "Options:",
    "  --accounts         Run in multi-user accounts mode (WORKSPACE_AUTH=accounts)",
    "  --local            Run in single-user local mode (WORKSPACE_AUTH=local)",
    "  --fresh            Use a clean temporary data directory under .data/fresh-*",
    "  --open             Open the setup link or workspace URL in your browser",
    "  --no-covers        Skip starting the local file covers companion service",
    "  --port, -p <port>  Port for the Vite dev server (default: 5173)",
    "  --help, -h         Show this help message",
    "",
    "Any additional Vite options (for example --host) are forwarded directly to Vite.",
  ].join("\n");
}

/** Parses wrapper options for `scripts/dev.mjs` while forwarding all Vite flags unchanged. */
export function parseDevArgs(argv = []) {
  const result = {
    help: false,
    accounts: false,
    local: false,
    fresh: false,
    open: false,
    noCovers: false,
    vitePort: DEFAULT_VITE_PORT,
    viteArgs: [],
  };

  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === "--") continue;
    if (arg === "--help" || arg === "-h") {
      result.help = true;
    } else if (arg === "--accounts") {
      result.accounts = true;
    } else if (arg === "--local") {
      result.local = true;
    } else if (arg === "--fresh") {
      result.fresh = true;
    } else if (arg === "--open") {
      result.open = true;
    } else if (arg === "--no-covers") {
      result.noCovers = true;
    } else if (arg === "--port" || arg === "-p") {
      const next = argv[++index];
      result.vitePort = parsePort(next, arg);
      result.viteArgs.push(arg, String(result.vitePort));
    } else if (arg.startsWith("--port=")) {
      result.vitePort = parsePort(arg.slice("--port=".length), "--port");
      result.viteArgs.push(`--port=${result.vitePort}`);
    } else {
      result.viteArgs.push(arg);
    }
  }

  if (result.local && result.accounts) {
    throw new Error("Choose either --local or --accounts, not both.");
  }
  return result;
}

/**
 * Resolves the workspace server environment for `pnpm dev`.
 * With no flags, returns `env` untouched for full backwards compatibility.
 */
export function resolveDevEnv({ args = {}, env = {}, envFile = {}, freshDir } = {}) {
  const valueFrom = (source, key) => {
    const raw = source?.[key];
    if (typeof raw !== "string") return undefined;
    const trimmed = raw.trim();
    return trimmed ? trimmed : undefined;
  };
  const defined = (key) => valueFrom(env, key) ?? valueFrom(envFile, key);
  const childEnv = { ...env };

  if (args.accounts) {
    childEnv.WORKSPACE_AUTH = "accounts";
    if (!defined("WORKSPACE_WORKER") && !defined("WORKSPACE_ROLES")) {
      childEnv.WORKSPACE_WORKER = "embedded";
    }
    if (!defined("WORKSPACE_URL")) {
      childEnv.WORKSPACE_URL = `http://localhost:${args.vitePort ?? DEFAULT_VITE_PORT}`;
    }
  } else if (args.local) {
    childEnv.WORKSPACE_AUTH = "local";
  }

  if (args.fresh) {
    childEnv.WORKSPACE_DATA = freshDir ?? freshDataDir(".data");
  }

  const effectiveAuth = args.accounts
    ? "accounts"
    : args.local
      ? "local"
      : (defined("WORKSPACE_AUTH") ?? "local");

  return { env: childEnv, auth: effectiveAuth };
}

function uniqueFreshDir(root, baseData = ".data") {
  const base = freshDataDir(baseData);
  let candidate = base;
  let suffix = 1;
  while (existsSync(resolve(root, candidate))) {
    candidate = `${base}-${suffix++}`;
  }
  return candidate;
}

async function main() {
  const root = fileURLToPath(new URL("..", import.meta.url));
  let args;
  try {
    args = parseDevArgs(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
  if (args.help) {
    console.log(formatDevHelp());
    return;
  }

  // The lists of modules follow the modules and this copy's features, which may have changed since `pnpm install`.
  writeModuleLists(root, { quiet: true, mode: process.env.NODE_ENV ?? "development" });

  const envFile = readEnvFile(join(root, ".env.local"));
  const freshDir = args.fresh ? uniqueFreshDir(root, ".data") : undefined;
  if (freshDir) mkdirSync(resolve(root, freshDir), { recursive: true });
  const { env: baseServerEnv, auth } = resolveDevEnv({ args, env: process.env, envFile, freshDir });

  const coversCompanion = shouldStartCoversCompanion({ args, env: process.env, envFile })
    ? await startLocalCoversCompanion({
      root,
      env: process.env,
      envFile,
      excludePorts: [Number(process.env.PORT || envFile.PORT || 3010), args.vitePort],
    })
    : { managed: false, ready: false, env: {}, children: [], stop() {} };
  const serverEnv = { ...coversCompanion.env, ...baseServerEnv };

  // The fourth channel is how the server says that it listens.
  const server = spawn(
    process.execPath,
    ["--env-file-if-exists=.env.local", "--experimental-strip-types", "apps/api/src/main.ts"],
    { cwd: root, env: serverEnv, stdio: ["inherit", "pipe", "inherit", "ipc"] },
  );

  let web;
  let closing = false;
  let setupUrl;
  let viteLocalUrl;
  let announced = false;
  let announceTimer;
  let opened = false;

  const announceAfterVite = () => {
    if (announced || !viteLocalUrl) return;
    announced = true;
    if (announceTimer) clearTimeout(announceTimer);
    if (setupUrl) {
      const rewritten = rewriteOriginUrl(setupUrl, viteLocalUrl);
      console.log(`\n  Set up the workspace: ${rewritten}\n`);
      if (args.open && !opened) {
        opened = true;
        openInBrowser(rewritten);
      }
    } else if (args.open && !opened) {
      opened = true;
      openInBrowser(viteLocalUrl);
    }
  };

  const scheduleAnnounce = (delayMs) => {
    if (announced || !viteLocalUrl) return;
    if (announceTimer) clearTimeout(announceTimer);
    announceTimer = setTimeout(announceAfterVite, delayMs);
  };

  const serverStdout = createInterface({ input: server.stdout });
  serverStdout.on("line", (line) => {
    process.stdout.write(`${line}\n`);
    const found = extractSetupUrl(line);
    if (!found) return;
    setupUrl = found;
    if (viteLocalUrl) {
      if (announced) {
        const rewritten = rewriteOriginUrl(setupUrl, viteLocalUrl);
        console.log(`\n  Set up the workspace: ${rewritten}\n`);
        if (args.open && !opened) {
          opened = true;
          openInBrowser(rewritten);
        }
      } else {
        scheduleAnnounce(120);
      }
    }
  });

  function close(code) {
    if (closing) return;
    closing = true;
    if (announceTimer) clearTimeout(announceTimer);
    serverStdout.close();
    coversCompanion.stop();
    server.kill();
    web?.kill();
    process.exitCode = code;
  }

  // The page starts after the server listens. Started together, a tab that is still open asks for the server
  // before its port is open, and Vite logs a proxy error that looks like a failure.
  function start() {
    if (web || closing) return;
    const viteEnv = {
      ...process.env,
      ...(process.stdout.isTTY && !process.env.NO_COLOR && !process.env.FORCE_COLOR ? { FORCE_COLOR: "1" } : {}),
    };
    web = spawn(
      process.execPath,
      ["node_modules/vite/bin/vite.js", ...args.viteArgs],
      { cwd: root, env: viteEnv, stdio: ["inherit", "pipe", "inherit"] },
    );
    let viteBuffer = "";
    web.stdout.on("data", (chunk) => {
      const text = chunk.toString("utf8");
      process.stdout.write(text);
      viteBuffer += text;
      const lines = viteBuffer.split(/\r?\n/);
      viteBuffer = lines.pop() ?? "";
      for (const line of lines) {
        const found = extractViteLocalUrl(line);
        if (found && !viteLocalUrl) {
          viteLocalUrl = found;
          // Wait briefly so Vite finishes printing its Network/help lines and server notes flush.
          scheduleAnnounce(setupUrl ? 150 : auth === "accounts" ? 450 : 150);
        }
      }
    });
    // The page is what this command is for: when it stops, everything stops.
    web.on("exit", (code) => close(code ?? 0));
  }

  server.once("message", start);
  // A server that is slow to start does not hold the page back for long.
  const startTimer = setTimeout(start, 5000);
  startTimer.unref();
  // The server may fail to start, most often because one is already running on its port. The page carries on and
  // uses whichever server answers there.
  server.on("exit", (code) => {
    if (!closing && code) {
      console.error("\nThe workspace server is not running from this command (see above). The page uses whichever server answers on its port; `pnpm serve` starts one on its own.\n");
    }
    start();
  });
  for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => close(0));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void main();
}
