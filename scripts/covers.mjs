// `pnpm covers`: bare-metal setup, status, and local companion runner for file covers (DS2).
// Reuses an installed Chrome / Chromium / Edge browser when available, or downloads a self-contained
// `chrome-headless-shell` into `.data/render-browser` (no Docker, no root, no system Chrome required).
//
//   pnpm covers            ensure render page, covers service deps, and a headless browser (reusing local Chrome or downloading chrome-headless-shell)
//   pnpm covers status     report browser, render page, and covers service readiness without changing anything
//   pnpm covers --download force downloading chrome-headless-shell into .data/render-browser even if system Chrome is present
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { createServer } from "node:net";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const COVERS_PORT_START = 3020;
export const COVERS_PORT_END = 3029;
const COVERS_READY_TIMEOUT_MS = 8_000;

/** Default cache directory for the auto-downloaded `chrome-headless-shell` binary. */
export const defaultBrowserCache = (root) => resolve(root, ".data", "render-browser");

/** Environment for browser resolution / installation, defaulting the cache directory into `.data/render-browser`. */
export function coversBrowserEnv(root, env = process.env) {
  const cache = env.UNIVER_RENDER_BROWSER_CACHE?.trim() || defaultBrowserCache(root);
  return { ...env, UNIVER_RENDER_BROWSER_CACHE: cache };
}

/** Loads `@univer-cli/univer-render-runtime` from `services/covers` (preferred) or root `node_modules`. */
async function loadRenderRuntime(root) {
  for (const base of [join(root, "services", "covers", "package.json"), join(root, "package.json")]) {
    if (!existsSync(base)) continue;
    try {
      const req = createRequire(base);
      const mod = req("@univer-cli/univer-render-runtime");
      if (mod?.resolveUniverRenderBrowser) return mod;
    } catch { /* try next */ }
  }
  return undefined;
}

/** Finds a free loopback TCP port in `[start, end]`, avoiding any ports in `exclude`. */
async function findFreeLoopbackPort(start, end, exclude = []) {
  const skip = new Set(exclude);
  for (let port = start; port <= end; port++) {
    if (skip.has(port)) continue;
    const free = await new Promise((resolveFree) => {
      const server = createServer();
      server.unref();
      server.once("error", () => resolveFree(false));
      server.listen(port, "127.0.0.1", () => server.close(() => resolveFree(true)));
    });
    if (free) return port;
  }
  throw new Error(`No free loopback port in ${start}-${end} for the local covers service.`);
}

/** Decides whether `pnpm start` / `pnpm dev` should auto-manage a local `services/covers` companion. */
export function shouldStartCoversCompanion({ args = {}, env = {}, envFile = {}, selectedFeatures } = {}) {
  const defined = (key) => {
    const fromEnv = typeof env[key] === "string" ? env[key].trim() : "";
    if (fromEnv) return fromEnv;
    const fromFile = typeof envFile[key] === "string" ? envFile[key].trim() : "";
    return fromFile || undefined;
  };
  if (args.minimal || args.noCovers) return false;
  if (defined("WORKSPACE_LOCAL_COMPANIONS")?.toLowerCase() === "off") return false;
  if (defined("WORKSPACE_COVERS_URL")) return false;
  const roles = defined("WORKSPACE_ROLES")?.split(",").map((r) => r.trim()).filter(Boolean);
  if (roles?.length && !roles.includes("api") && !roles.includes("worker")) return false;
  if (selectedFeatures && !selectedFeatures.has("office") && !selectedFeatures.has("drive")) return false;
  return true;
}

/** Ensures `services/covers/node_modules` has its dependencies installed. */
export function ensureCoversServiceInstalled(root, { quiet = false } = {}) {
  const serviceDir = join(root, "services", "covers");
  if (!existsSync(join(serviceDir, "package.json"))) return false;
  if (existsSync(join(serviceDir, "node_modules", "pdfjs-dist")) && existsSync(join(serviceDir, "node_modules", "@univer-cli", "unit-screenshot"))) {
    return true;
  }
  if (!quiet) console.log("Installing covers service dependencies (services/covers)...");
  const pnpm = process.platform === "win32" ? "pnpm.cmd" : "pnpm";
  const result = spawnSync(pnpm, ["install", "--ignore-workspace", "--frozen-lockfile", "--prefer-offline"], {
    cwd: serviceDir,
    stdio: quiet ? "ignore" : "inherit",
    shell: process.platform === "win32",
    env: { ...process.env, CI: "1" },
  });
  return result.status === 0;
}

/** Waits until the local covers companion answers `/health/ready` or exits. */
async function waitForCoversReady(url, child, timeoutMs = COVERS_READY_TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) return false;
    try {
      const response = await fetch(`${url}/health/ready`, { signal: AbortSignal.timeout(1000) });
      if (response.ok) return true;
    } catch { /* retry until listening */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
}

/** Spawns `services/covers/main.ts` on `127.0.0.1:<port>`. */
function spawnCoversProcess({ root, port, env, pageRoot }) {
  const serviceDir = join(root, "services", "covers");
  const child = spawn(process.execPath, ["--experimental-strip-types", "main.ts"], {
    cwd: serviceDir,
    env: {
      ...coversBrowserEnv(root, env),
      HOST: "127.0.0.1",
      PORT: String(port),
      WORKSPACE_RENDER_PAGE: pageRoot,
    },
    // Ignore stdout/stderr so an unread OS pipe buffer can never stall the companion process.
    stdio: ["ignore", "ignore", "ignore"],
  });
  return child;
}

/**
 * Starts the local covers companion when `dist-render` is built and a Chromium browser is present (reusing system
 * Chrome/Chromium/Edge or cached `chrome-headless-shell`). On a clean server with no browser installed, starts a
 * non-blocking background download of `chrome-headless-shell` into `.data/render-browser` and launches the covers
 * service once ready, so startup is never blocked and offline environments degrade cleanly.
 */
export async function startLocalCoversCompanion({
  root,
  env = process.env,
  envFile = {},
  excludePorts = [],
  autoInstallBrowser = true,
  log = (line) => console.log(line),
} = {}) {
  const pageRoot = env.WORKSPACE_RENDER_PAGE?.trim() || envFile.WORKSPACE_RENDER_PAGE?.trim() || resolve(root, "dist-render");
  if (!existsSync(join(pageRoot, "index.html"))) {
    log('File covers: render page not built yet. Run "pnpm covers" to enable file covers.');
    return { managed: false, ready: false, env: {}, children: [], stop() {} };
  }
  if (!ensureCoversServiceInstalled(root, { quiet: true })) {
    log('File covers: could not install services/covers dependencies. Run "pnpm covers" to retry.');
    return { managed: false, ready: false, env: {}, children: [], stop() {} };
  }
  const runtime = await loadRenderRuntime(root);
  if (!runtime) {
    return { managed: false, ready: false, env: {}, children: [], stop() {} };
  }
  const browserEnv = coversBrowserEnv(root, { ...envFile, ...env });
  const resolved = await runtime.resolveUniverRenderBrowser({ env: browserEnv }).catch(() => ({ status: "missing" }));
  let port;
  try {
    port = await findFreeLoopbackPort(COVERS_PORT_START, COVERS_PORT_END, excludePorts);
  } catch (error) {
    log(`File covers: ${error instanceof Error ? error.message : String(error)} Continuing without local covers.`);
    return { managed: false, ready: false, env: {}, children: [], stop() {} };
  }
  const url = `http://127.0.0.1:${port}`;
  const children = [];
  let stopped = false;

  const stop = () => {
    stopped = true;
    for (const child of children) {
      if (child.exitCode === null) child.kill();
    }
  };

  if (resolved.status === "found") {
    const child = spawnCoversProcess({ root, port, env: browserEnv, pageRoot });
    children.push(child);
    const ready = await waitForCoversReady(url, child);
    if (!ready) {
      stop();
      log('File covers: local cover service did not become ready. Run "pnpm covers" to diagnose.');
      return { managed: false, ready: false, env: {}, children: [], stop() {} };
    }
    return {
      managed: true,
      ready: true,
      url,
      browserSource: resolved.source,
      env: { WORKSPACE_COVERS_URL: url },
      children,
      stop,
    };
  }

  if (!autoInstallBrowser) {
    log('File covers: no browser found. Run "pnpm covers" to install chrome-headless-shell, or set UNIVER_RENDER_BROWSER.');
    return { managed: false, ready: false, env: {}, children: [], stop() {} };
  }

  // Bare-metal out-of-the-box path: return immediately so startup is never blocked, download `chrome-headless-shell`
  // into `.data/render-browser` in the background, and launch the covers service on `port` once ready.
  log('File covers: no local Chrome found; downloading chrome-headless-shell in the background (or run "pnpm covers" manually)...');
  const cacheDir = browserEnv.UNIVER_RENDER_BROWSER_CACHE;
  mkdirSync(cacheDir, { recursive: true });
  void (async () => {
    try {
      const installed = await runtime.installUniverRenderBrowser({
        cacheDir,
        downloadBaseUrl: browserEnv.UNIVER_RENDER_BROWSER_DOWNLOAD_BASE_URL?.trim() || undefined,
        env: browserEnv,
      });
      await runtime.probeUniverRenderBrowser({ executablePath: installed.executablePath });
      if (stopped) return;
      const child = spawnCoversProcess({
        root,
        port,
        env: { ...browserEnv, UNIVER_RENDER_BROWSER: installed.executablePath },
        pageRoot,
      });
      children.push(child);
      const ready = await waitForCoversReady(url, child);
      if (ready && !stopped) {
        log(`File covers: ready (${installed.executablePath}).`);
      } else {
        if (child.exitCode === null) child.kill();
      }
    } catch (error) {
      if (!stopped) {
        log(`File covers: background browser setup skipped (${error instanceof Error ? error.message : String(error)}). Run "pnpm covers" when online, or set UNIVER_RENDER_BROWSER.`);
      }
    }
  })();

  return {
    managed: true,
    ready: false,
    installing: true,
    url,
    env: { WORKSPACE_COVERS_URL: url },
    children,
    stop,
  };
}

/** CLI entry point for `pnpm covers [install|status] [--download]`. */
async function cli() {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const args = process.argv.slice(2);
  const command = args.find((arg) => !arg.startsWith("-")) ?? "install";
  const forceDownload = args.includes("--download");
  const pageRoot = process.env.WORKSPACE_RENDER_PAGE?.trim() || resolve(root, "dist-render");
  const browserEnv = coversBrowserEnv(root, process.env);

  if (command === "help" || args.includes("--help") || args.includes("-h")) {
    console.log([
      "Usage: pnpm covers [install|status] [--download]",
      "",
      "  install (default)  Install services/covers deps, build dist-render if missing, and ensure a Chromium browser",
      "                     (reuses local Chrome/Chromium/Edge, or downloads chrome-headless-shell into .data/render-browser)",
      "  status             Check browser, render page, and covers service readiness",
      "  --download         Always download chrome-headless-shell into .data/render-browser even if system Chrome exists",
    ].join("\n"));
    return;
  }

  if (command === "status") {
    const pageReady = existsSync(join(pageRoot, "index.html"));
    const depsReady = existsSync(join(root, "services", "covers", "node_modules", "pdfjs-dist"));
    const runtime = await loadRenderRuntime(root);
    const browser = runtime ? await runtime.resolveUniverRenderBrowser({ env: browserEnv }).catch(() => ({ status: "missing" })) : { status: "missing" };
    console.log(`Render page:    ${pageReady ? `ready (${pageRoot})` : `missing (run "pnpm build:render")`}`);
    console.log(`Covers service: ${depsReady ? "installed" : `not installed (run "pnpm covers")`}`);
    console.log(`Browser:        ${browser.status === "found" ? `${browser.executablePath} (${browser.source})` : `missing (run "pnpm covers")`}`);
    if (!pageReady || !depsReady || browser.status !== "found") process.exitCode = 1;
    return;
  }

  if (command !== "install") {
    console.error(`Unknown subcommand "${command}". Use "pnpm covers", "pnpm covers status", or "pnpm covers --help".`);
    process.exit(1);
  }

  if (!ensureCoversServiceInstalled(root)) {
    console.error("Failed to install services/covers dependencies.");
    process.exit(1);
  }

  const runtime = await loadRenderRuntime(root);
  if (!runtime) {
    console.error("Could not load @univer-cli/univer-render-runtime.");
    process.exit(1);
  }

  let executablePath;
  if (!forceDownload) {
    const found = await runtime.resolveUniverRenderBrowser({ env: browserEnv }).catch(() => ({ status: "missing" }));
    if (found.status === "found") {
      executablePath = found.executablePath;
      console.log(`Using existing browser (${found.source}): ${executablePath}`);
    }
  }
  if (!executablePath) {
    const cacheDir = browserEnv.UNIVER_RENDER_BROWSER_CACHE;
    mkdirSync(cacheDir, { recursive: true });
    console.log(`Downloading headless Chromium into ${cacheDir}...`);
    const installed = await runtime.installUniverRenderBrowser({
      cacheDir,
      downloadBaseUrl: browserEnv.UNIVER_RENDER_BROWSER_DOWNLOAD_BASE_URL?.trim() || undefined,
      env: browserEnv,
    });
    executablePath = installed.executablePath;
    console.log(`Installed browser (${installed.buildId}): ${executablePath}`);
  }
  console.log("Probing browser...");
  await runtime.probeUniverRenderBrowser({ executablePath });

  if (!existsSync(join(pageRoot, "index.html"))) {
    console.log("Building render page (pnpm build:render)...");
    const pnpm = process.platform === "win32" ? "pnpm.cmd" : "pnpm";
    const built = spawnSync(pnpm, ["build:render"], { cwd: root, stdio: "inherit", shell: process.platform === "win32" });
    if (built.status !== 0) process.exit(built.status ?? 1);
  }

  console.log("File covers are ready. `pnpm start` and `pnpm dev` will use this browser automatically.");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void cli();
}
