// `pnpm start`: one-command startup for Open Workspace.
// Builds the web app automatically when `dist/index.html` is missing, defaults to multi-user
// accounts mode with an embedded worker and automatic free-port selection, optionally enrolls
// and serves LAN HTTPS (`--https`, `--ip`, `--trust`), respects existing environment / `.env.local`
// settings, and prints one clean startup summary box.
import { spawn, spawnSync } from "node:child_process";
import { randomBytes, X509Certificate } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, isIP } from "node:net";
import { homedir, networkInterfaces, tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import { complete, loadFeatures, without as withoutFeature } from "./features.mjs";
import { shouldStartCoversCompanion, startLocalCoversCompanion } from "./covers.mjs";
import { writeModuleLists } from "./modules.mjs";

const DEFAULT_PORT_START = 3010;
const DEFAULT_PORT_END = 3030;
const MEDIA_PORT_START = 3030;
const MEDIA_PORT_END = 3049;
const CALL_VOICE_PORT_START = 3070;
const CALL_VOICE_PORT_END = 3089;
const COMPANION_READY_TIMEOUT_MS = 15_000;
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

const VIRTUAL_IFACE_PATTERN = /^(lo|utun|tun|tap|docker|br-|veth|virbr|vmnet|vboxnet|tailscale|wg|bridge|awdl|llw|anpi|gif|stf|ap|vethernet|wsl|hyper-v)/i;

/** Returns true when `ip` is a single RFC 1918 private IPv4 address (`10/8`, `172.16/12`, `192.168/16`). */
export function isPrivateIpv4(ip) {
  if (typeof ip !== "string" || isIP(ip) !== 4) return false;
  const [first, second] = ip.split(".").map(Number);
  return first === 10 || (first === 192 && second === 168) || (first === 172 && second >= 16 && second <= 31);
}

/** Detects the best private IPv4 LAN address on this machine, preferring physical LAN/Wi-Fi adapters. */
export function detectPrivateIpv4(interfaces = networkInterfaces()) {
  const physical = [];
  const virtual = [];
  for (const [name, entries] of Object.entries(interfaces ?? {})) {
    if (!Array.isArray(entries)) continue;
    const isVirtual = VIRTUAL_IFACE_PATTERN.test(name);
    for (const entry of entries) {
      if (!entry || entry.internal) continue;
      if (entry.family !== "IPv4" && entry.family !== 4) continue;
      if (!isPrivateIpv4(entry.address)) continue;
      (isVirtual ? virtual : physical).push(entry.address);
    }
  }
  return physical[0] ?? virtual[0];
}

/** Parses and validates a private IPv4 address for `--ip`. */
export function parsePrivateIp(raw, flag = "--ip") {
  const value = typeof raw === "string" ? raw.trim() : "";
  if (!isPrivateIpv4(value)) {
    throw new Error(`${flag} must be a private IPv4 address from 10/8, 172.16/12, or 192.168/16.`);
  }
  return value;
}

/** Maps a Node `process.platform` value to the canonical LAN trust artifact format. */
export function trustFormatForPlatform(platform = process.platform) {
  if (platform === "darwin") return "command";
  if (platform === "win32") return "ps1";
  return "sh";
}

/** Builds the OS command and arguments to run the generated local root CA trust script. */
export function localTrustCommand(platform, scriptPath, { elevated = false } = {}) {
  if (platform === "darwin") {
    return { command: "bash", args: [scriptPath] };
  }
  if (platform === "win32") {
    if (elevated) {
      return {
        command: "powershell.exe",
        args: ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", scriptPath],
      };
    }
    const escaped = scriptPath.replaceAll("'", "''");
    return {
      command: "powershell.exe",
      args: [
        "-NoProfile",
        "-ExecutionPolicy",
        "Bypass",
        "-Command",
        `Start-Process powershell.exe -Verb RunAs -Wait -ArgumentList @('-NoProfile','-ExecutionPolicy','Bypass','-File','${escaped}')`,
      ],
    };
  }
  return { command: "sh", args: [scriptPath] };
}

/** Checks whether the enrolled LAN HTTPS root CA is already trusted by the current operating system. */
export function isRootTrustedLocally({ sha1, fingerprint, platform = process.platform, run = spawnSync, exists = existsSync, readFile = readFileSync }) {
  const normalizedSha1 = String(sha1 ?? "").replaceAll(":", "").toUpperCase();
  const normalizedFp = String(fingerprint ?? "").toUpperCase();
  if (!normalizedSha1 && !normalizedFp) return false;
  try {
    if (platform === "darwin") {
      const certs = run("security", ["find-certificate", "-a", "-Z", "/Library/Keychains/System.keychain"], { encoding: "utf8" });
      if (certs.status !== 0 || !String(certs.stdout ?? "").toUpperCase().includes(normalizedSha1)) return false;
      const trust = run("security", ["dump-trust-settings", "-d"], { encoding: "utf8" });
      return trust.status === 0 && String(trust.stdout ?? "").toUpperCase().includes(normalizedSha1);
    }
    if (platform === "win32") {
      const check = run("certutil.exe", ["-verifystore", "Root", normalizedSha1], { encoding: "utf8" });
      return check.status === 0;
    }
    const shortFp = normalizedFp.replaceAll(":", "").toLowerCase().slice(0, 12);
    const filename = `open-workspace-${shortFp}.crt`;
    for (const dir of ["/usr/local/share/ca-certificates", "/etc/pki/ca-trust/source/anchors"]) {
      const candidate = join(dir, filename);
      if (!exists(candidate)) continue;
      const installed = new X509Certificate(readFile(candidate));
      if (installed.fingerprint256.toUpperCase() === normalizedFp) return true;
    }
    return false;
  } catch {
    return false;
  }
}

/** Parses a comma-separated feature list flag (`--only` / `--without`). */
function parseFeatureList(raw, flag) {
  const items = typeof raw === "string" ? raw.split(",").map((item) => item.trim()).filter(Boolean) : [];
  if (!items.length) {
    throw new Error(`${flag} requires a comma-separated list of features (for example: ${flag} office,chat).`);
  }
  return items;
}

/** Parses command-line arguments for `scripts/start.mjs`. */
export function parseStartArgs(argv = []) {
  const result = {
    help: false,
    dev: false,
    fresh: false,
    local: false,
    accounts: false,
    https: false,
    trust: false,
    ip: undefined,
    open: false,
    build: false,
    port: undefined,
    only: undefined,
    without: undefined,
    minimal: false,
    noMedia: false,
    noCovers: false,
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
    } else if (arg === "--https" || arg === "--lan") {
      result.https = true;
    } else if (arg === "--trust") {
      result.trust = true;
      result.https = true;
    } else if (arg === "--ip") {
      const next = argv[++index];
      if (isDev && next !== undefined) result.devArgs.push(next);
      result.ip = parsePrivateIp(next, "--ip");
      result.https = true;
    } else if (arg.startsWith("--ip=")) {
      result.ip = parsePrivateIp(arg.slice("--ip=".length), "--ip");
      result.https = true;
    } else if (arg === "--only") {
      const next = argv[++index];
      if (isDev && next !== undefined) result.devArgs.push(next);
      result.only = parseFeatureList(next, "--only");
    } else if (arg.startsWith("--only=")) {
      result.only = parseFeatureList(arg.slice("--only=".length), "--only");
    } else if (arg === "--without") {
      const next = argv[++index];
      if (isDev && next !== undefined) result.devArgs.push(next);
      result.without = parseFeatureList(next, "--without");
    } else if (arg.startsWith("--without=")) {
      result.without = parseFeatureList(arg.slice("--without=".length), "--without");
    } else if (arg === "--minimal") {
      result.minimal = true;
    } else if (arg === "--no-media") {
      result.noMedia = true;
    } else if (arg === "--no-covers") {
      result.noCovers = true;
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
  if (result.only && result.without) {
    throw new Error("Choose either --only or --without, not both.");
  }
  if (result.https && result.local) {
    throw new Error("LAN HTTPS requires multi-user accounts mode. Remove --local to use --https.");
  }
  if (result.https && result.dev) {
    throw new Error("--https is supported with `pnpm start`, not --dev.");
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
  lanIp,
  modules,
  companionEnv,
} = {}) {
  const valueFrom = (source, key) => {
    const raw = source?.[key];
    if (typeof raw !== "string") return undefined;
    const trimmed = raw.trim();
    return trimmed ? trimmed : undefined;
  };
  const defined = (key) => valueFrom(env, key) ?? valueFrom(envFile, key);
  const childEnv = { ...env };
  const useHttps = Boolean(args.https);

  const host = useHttps ? "127.0.0.1" : (defined("HOST") ?? "127.0.0.1");
  if (useHttps && defined("HOST") && defined("HOST") !== "127.0.0.1") {
    childEnv.HOST = "127.0.0.1";
  }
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
  if (useHttps) {
    auth = "accounts";
    childEnv.WORKSPACE_AUTH = "accounts";
  } else if (args.local) {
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
  if (useHttps) {
    const resolvedLanIp = lanIp ?? args.ip;
    if (!resolvedLanIp) {
      throw new Error("LAN HTTPS requires a private IPv4 address.");
    }
    url = `https://${resolvedLanIp}:${resolvedPort}`;
    childEnv.WORKSPACE_URL = url;
  } else if (existingUrl) {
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

  if (modules?.length) {
    childEnv.WORKSPACE_MODULES = modules.join(",");
  }

  // Inject auto-managed local companion settings only where the user has not explicitly configured them.
  if (companionEnv) {
    for (const [key, value] of Object.entries(companionEnv)) {
      if (value && !defined(key)) {
        childEnv[key] = value;
      }
    }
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
      ...(useHttps ? { https: true, lanIp: lanIp ?? args.ip } : {}),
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
export function formatBanner({ url, setupUrl, auth = "accounts", database = "sqlite", data = ".data", https = false, fingerprint, trusted, services }) {
  const rule = "=".repeat(60);
  const lines = [
    rule,
    "  Open Workspace is ready",
    `  URL:        ${url}`,
    ...(setupUrl ? [`  Setup link: ${setupUrl}`] : []),
    ...(https && fingerprint
      ? [`  HTTPS CA:   SHA-256 ${fingerprint} (${trusted ? "trusted on this device" : "not yet trusted on this device"})`]
      : []),
    ...(https && fingerprint && !trusted
      ? ["  Trust tip:  Run `pnpm start --https --trust` once, or open Admin › HTTPS and device trust"]
      : []),
    `  Mode:       ${formatMode({ auth, database, data })}`,
    ...(services ? [`  Services:   ${services}`] : []),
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
    "  (default)          Build if needed and start full Open Workspace (built-in Chat + Meet media)",
    "  --https            Serve LAN HTTPS on your private IPv4 with an enrolled local CA",
    "  --ip <ipv4>        Pin the private IPv4 for LAN HTTPS (implies --https)",
    "  --trust            Trust the local HTTPS root CA on this device once (implies --https)",
    "  --only <list>      Start core plus only the named features (comma-separated)",
    "  --without <list>   Start all features except the named ones (comma-separated)",
    "  --minimal          Skip local Meet media, call-voice, and file covers companion services",
    "  --no-media         Alias to skip local Meet media and call-voice companion services",
    "  --no-covers        Skip starting the local file covers companion service",
    "  --fresh            Use a clean temporary data directory under .data/fresh-*",
    "  --local            Start in single-user local mode without accounts",
    "  --accounts         Force multi-user accounts mode (WORKSPACE_AUTH=accounts)",
    "  --port <number>    Pin a listening port (default: first free in 3010-3030)",
    "  --open             Open the setup link or workspace URL in your browser",
    "  --build            Force rebuilding the web app before starting",
    "  --dev              Run Vite + API dev servers via scripts/dev.mjs",
    "  --help, -h         Show this help message",
  ].join("\n");
}

/** Decides which optional local companion services `pnpm start` should auto-manage. */
export function shouldStartCompanions({ args = {}, env = {}, envFile = {}, selectedFeatures } = {}) {
  const defined = (key) => {
    const fromEnv = typeof env[key] === "string" ? env[key].trim() : "";
    if (fromEnv) return fromEnv;
    const fromFile = typeof envFile[key] === "string" ? envFile[key].trim() : "";
    return fromFile || undefined;
  };
  if (args.minimal || args.noMedia || args.dev) return { media: false, callVoice: false };
  if (defined("WORKSPACE_LOCAL_COMPANIONS")?.toLowerCase() === "off") return { media: false, callVoice: false };
  const roles = defined("WORKSPACE_ROLES")?.split(",").map((r) => r.trim()).filter(Boolean);
  if (roles?.length && !roles.includes("api")) return { media: false, callVoice: false };
  const hasRtc = !selectedFeatures || selectedFeatures.has("rtc") || selectedFeatures.has("meet");
  if (!hasRtc) return { media: false, callVoice: false };
  const externalMedia = Boolean(defined("WORKSPACE_RTC_MEDIA_URL"));
  const externalCallVoice = Boolean(defined("WORKSPACE_RTC_CALL_VOICE_URL"));
  return {
    media: !externalMedia,
    callVoice: !externalCallVoice,
  };
}

/** Resolves `--only` / `--without` feature overrides against module manifests. */
export function resolveStartFeatures(root, { only, without } = {}) {
  const features = loadFeatures(root);
  const allOptional = features.filter((feature) => !feature.core).map((feature) => feature.id);
  const validate = (ids) => {
    const unknown = ids.filter((id) => !features.some((feature) => feature.id === id));
    if (unknown.length) {
      throw new Error(`Unknown feature${unknown.length === 1 ? "" : "s"}: ${unknown.join(", ")}. Available: ${features.map((feature) => feature.id).join(", ")}.`);
    }
  };
  if (only?.length) {
    validate(only);
    return complete(features, only);
  }
  if (without?.length) {
    validate(without);
    return without.reduce((choice, id) => withoutFeature(features, choice, id), complete(features, allOptional));
  }
  return undefined;
}

/** Loads or creates private local companion shared secrets under `<dataDir>/local-services.json`. */
export function ensureLocalServiceSecrets(dataDir) {
  mkdirSync(dataDir, { recursive: true });
  const filePath = join(dataDir, "local-services.json");
  let existing = {};
  if (existsSync(filePath)) {
    try {
      existing = JSON.parse(readFileSync(filePath, "utf8")) ?? {};
    } catch {
      existing = {};
    }
  }
  const secret = (value) => (typeof value === "string" && Buffer.byteLength(value) >= 32 ? value : randomBytes(36).toString("base64url"));
  const next = {
    mediaSecret: secret(existing.mediaSecret),
    grantKey: secret(existing.grantKey),
    callVoiceSecret: secret(existing.callVoiceSecret),
  };
  if (next.mediaSecret !== existing.mediaSecret || next.grantKey !== existing.grantKey || next.callVoiceSecret !== existing.callVoiceSecret || !existsSync(filePath)) {
    writeFileSync(filePath, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  }
  return next;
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

/** Probes `start..end` on `host` (and any extra bind hosts) and returns the first port free on all of them. */
export async function findFreePort(start = DEFAULT_PORT_START, end = DEFAULT_PORT_END, host = "127.0.0.1", extraHosts = [], excludePorts = []) {
  const hosts = [...new Set([host, ...extraHosts].filter(Boolean))];
  const excluded = new Set(excludePorts);
  for (let port = start; port <= end; port++) {
    if (excluded.has(port)) continue;
    let free = true;
    for (const bindHost of hosts) {
      const ok = await new Promise((resolvePort) => {
        const probe = createServer();
        probe.unref();
        probe.once("error", () => resolvePort(false));
        probe.once("listening", () => probe.close(() => resolvePort(true)));
        probe.listen(port, bindHost);
      });
      if (!ok) {
        free = false;
        break;
      }
    }
    if (free) return port;
  }
  throw new Error(`No free port found between ${start} and ${end} on ${hosts.join(", ")}. Free a port or pass --port <number>.`);
}

/** Runs `pnpm <args>` cross-platform and resolves when the command exits with code 0. */
function runPnpm(args, { cwd, stdio = "inherit" }) {
  return new Promise((resolveRun, rejectRun) => {
    const execPath = process.env.npm_execpath;
    const isJsExec = Boolean(execPath && /\.(c|m)?js$/i.test(execPath));
    const child = isJsExec
      ? spawn(process.execPath, [execPath, ...args], { cwd, stdio })
      : spawn(process.platform === "win32" ? "pnpm.cmd" : "pnpm", args, { cwd, stdio, shell: process.platform === "win32" });
    let capturedErr = "";
    if (stdio === "pipe" && child.stderr) {
      child.stderr.on("data", (chunk) => { capturedErr += String(chunk); });
    }
    child.once("error", rejectRun);
    child.once("exit", (code, signal) => {
      if (code === 0) resolveRun();
      else rejectRun(new Error(capturedErr.trim() || `pnpm ${args.join(" ")} failed${signal ? ` (${signal})` : ` with exit code ${code ?? 1}`}.`));
    });
  });
}

/** Resolves server module IDs for a selected feature set via `scripts/resolve-modules.ts`. */
function resolveServerModules(root, selectedFeatures) {
  const helper = fileURLToPath(new URL("./resolve-modules.ts", import.meta.url));
  const result = spawnSync(
    process.execPath,
    ["--experimental-strip-types", "--no-warnings=ExperimentalWarning", helper, [...selectedFeatures].sort().join(",")],
    { cwd: root, encoding: "utf8" },
  );
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(result.stderr?.trim() || "Failed to resolve feature modules.");
  }
  return JSON.parse(result.stdout.trim());
}

/** Ensures a standalone service under `services/<name>` has its isolated dependencies installed. */
async function ensureServiceInstalled(root, serviceName, requiredPkgPath, label) {
  const serviceDir = join(root, "services", serviceName);
  if (!existsSync(join(serviceDir, "package.json"))) return false;
  if (existsSync(join(serviceDir, "node_modules", ...requiredPkgPath))) return true;
  console.log(`Preparing ${label} (first-time setup)...`);
  await runPnpm(["--dir", serviceDir, "install", "--ignore-workspace", "--frozen-lockfile", "--prefer-offline"], {
    cwd: root,
    stdio: "pipe",
  });
  return existsSync(join(serviceDir, "node_modules", ...requiredPkgPath));
}

/** Spawns a local companion service (`services/media` or `services/call-voice`) and waits for IPC `"ready"`. */
function spawnCompanionService({ serviceDir, env, label, timeoutMs = COMPANION_READY_TIMEOUT_MS }) {
  return new Promise((resolveStart, rejectStart) => {
    const child = spawn(
      process.execPath,
      ["--experimental-strip-types", "--no-warnings=ExperimentalWarning", "main.ts"],
      { cwd: serviceDir, env, stdio: ["ignore", "pipe", "pipe", "ipc"] },
    );
    let settled = false;
    let stderr = "";
    const finish = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) {
        try { child.kill("SIGTERM"); } catch {}
        rejectStart(err);
      } else {
        resolveStart(child);
      }
    };
    const timer = setTimeout(() => finish(new Error(`${label} did not become ready within ${Math.round(timeoutMs / 1000)}s.`)), timeoutMs);
    timer.unref?.();
    child.stderr?.on("data", (chunk) => {
      if (stderr.length < 2000) stderr += String(chunk);
    });
    child.once("error", (error) => finish(error));
    child.once("message", (message) => {
      if (message === "ready") finish(null);
    });
    child.once("exit", (code, signal) => {
      finish(new Error(stderr.trim() || `${label} exited before becoming ready (${signal ?? code ?? 1}).`));
    });
  });
}

/** Auto-starts local Meet companion services (`services/media`, `services/call-voice`) when enabled; degrades gracefully. */
async function startLocalCompanions({ root, dataDir, plan, env, envFile, apiPort, lanIp }) {
  const started = [];
  const injectedEnv = {};
  let mediaReady = false;
  let callVoiceReady = false;
  if (!plan.media && !plan.callVoice) {
    return { children: started, env: injectedEnv, mediaReady, callVoiceReady };
  }

  const secrets = ensureLocalServiceSecrets(dataDir);
  const defined = (key) => env[key]?.trim() || envFile[key]?.trim();
  const usedPorts = [apiPort].filter((p) => typeof p === "number");

  if (plan.media) {
    try {
      const installed = await ensureServiceInstalled(root, "media", ["mediasoup"], "Meet media service");
      if (installed) {
        const mediaPort = await findFreePort(MEDIA_PORT_START, MEDIA_PORT_END, "127.0.0.1", [], usedPorts);
        usedPorts.push(mediaPort);
        const mediaSecret = defined("WORKSPACE_RTC_MEDIA_SECRET") || secrets.mediaSecret;
        const grantKey = defined("WORKSPACE_RTC_GRANT_KEY") || secrets.grantKey;
        const child = await spawnCompanionService({
          serviceDir: join(root, "services", "media"),
          label: "Meet media service",
          env: {
            ...env,
            HOST: "127.0.0.1",
            PORT: String(mediaPort),
            WORKSPACE_RTC_MEDIA_SECRET: mediaSecret,
            WORKSPACE_RTC_WORKERS: defined("WORKSPACE_RTC_WORKERS") || "2",
            WORKSPACE_RTC_LISTEN_IP: defined("WORKSPACE_RTC_LISTEN_IP") || "0.0.0.0",
            WORKSPACE_RTC_ANNOUNCED_ADDRESS: defined("WORKSPACE_RTC_ANNOUNCED_ADDRESS") || lanIp || "127.0.0.1",
          },
        });
        started.push(child);
        injectedEnv.WORKSPACE_RTC_MEDIA_URL = `http://127.0.0.1:${mediaPort}`;
        injectedEnv.WORKSPACE_RTC_MEDIA_SECRET = mediaSecret;
        injectedEnv.WORKSPACE_RTC_GRANT_KEY = grantKey;
        mediaReady = true;
      }
    } catch (error) {
      console.warn(`Meet media service skipped (${error instanceof Error ? error.message : String(error)}). Pass --minimal or --no-media to hide this.`);
    }
  }

  if (plan.callVoice && (mediaReady || Boolean(defined("WORKSPACE_RTC_MEDIA_URL")))) {
    try {
      const installed = await ensureServiceInstalled(root, "call-voice", ["@open-workspace", "core"], "Meet call-voice service");
      if (installed) {
        const voicePort = await findFreePort(CALL_VOICE_PORT_START, CALL_VOICE_PORT_END, "127.0.0.1", [], usedPorts);
        usedPorts.push(voicePort);
        const callVoiceSecret = defined("WORKSPACE_RTC_CALL_VOICE_SECRET") || secrets.callVoiceSecret;
        const child = await spawnCompanionService({
          serviceDir: join(root, "services", "call-voice"),
          label: "Meet call-voice service",
          env: {
            ...env,
            HOST: "127.0.0.1",
            PORT: String(voicePort),
            WORKSPACE_RTC_CALL_VOICE_SECRET: callVoiceSecret,
            WORKSPACE_CALL_VOICE_RECEIVE_IP: defined("WORKSPACE_CALL_VOICE_RECEIVE_IP") || "127.0.0.1",
          },
        });
        started.push(child);
        injectedEnv.WORKSPACE_RTC_CALL_VOICE_URL = `http://127.0.0.1:${voicePort}`;
        injectedEnv.WORKSPACE_RTC_CALL_VOICE_SECRET = callVoiceSecret;
        callVoiceReady = true;
      }
    } catch (error) {
      console.warn(`Meet call-voice service skipped (${error instanceof Error ? error.message : String(error)}).`);
    }
  }

  return { children: started, env: injectedEnv, mediaReady, callVoiceReady };
}

/** Summarizes active workspace capabilities for the startup banner. */
export function formatServicesSummary({ chatIncluded = true, matrixConfigured = false, meetIncluded = true, mediaReady = false, callVoiceReady = false, externalMedia = false, minimal = false, coversStatus }) {
  const parts = [];
  if (chatIncluded) parts.push(matrixConfigured ? "Chat (Matrix)" : "Chat (built-in)");
  if (meetIncluded) {
    if (externalMedia) parts.push("Meet media (configured)");
    else if (mediaReady && callVoiceReady) parts.push("Meet media & voice (ready)");
    else if (mediaReady) parts.push("Meet media (ready)");
    else if (minimal) parts.push("Meet media (skipped)");
    else parts.push("Meet signaling only");
  }
  if (coversStatus) parts.push(`Covers (${coversStatus})`);
  return parts.length ? parts.join(" · ") : undefined;
}

function isSuppressedServerLine(line) {
  const clean = stripAnsi(line).trim();
  return clean.startsWith("Workspace server is running at ")
    || clean.startsWith("Workspace LAN HTTPS is running at ")
    || clean.startsWith("Set up the workspace:")
    || clean.startsWith("The link works once, within 24 hours.");
}

/** Runs `scripts/lan-https-setup.ts` and returns trimmed stdout (throwing stderr message on failure). */
function runLanSetupHelper(root, helperArgs) {
  const helper = fileURLToPath(new URL("./lan-https-setup.ts", import.meta.url));
  const result = spawnSync(
    process.execPath,
    ["--experimental-strip-types", "--no-warnings=ExperimentalWarning", helper, ...helperArgs],
    { cwd: root, encoding: "utf8" },
  );
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(result.stderr?.trim() || result.stdout?.trim() || "LAN HTTPS setup failed.");
  }
  return result.stdout;
}

/** Ensures `<dataDir>/lan-https/` exists for the chosen or existing private IPv4 and returns its CA info. */
function ensureLanHttps(root, { dataDir, ip, explicitIp }) {
  const helperArgs = ["init", "--data", dataDir];
  if (ip) helperArgs.push("--ip", ip);
  if (explicitIp) helperArgs.push("--explicit");
  const raw = runLanSetupHelper(root, helperArgs).trim();
  return JSON.parse(raw);
}

/** Returns true when the current Windows process already holds Administrator privileges. */
function isWindowsElevated() {
  const check = spawnSync("net", ["session"], { stdio: "ignore" });
  return check.status === 0;
}

/** Installs local OS trust for the enrolled LAN HTTPS root CA via one native confirmation prompt. */
function installLocalRootTrust({ root, dataDir, ip, fingerprint, sha1, rootPemPath, platform = process.platform }) {
  const format = trustFormatForPlatform(platform);
  const scriptContent = runLanSetupHelper(root, ["script", "--data", dataDir, "--ip", ip, "--format", format]);
  const extension = format === "ps1" ? "ps1" : format === "command" ? "command" : "sh";
  const stage = mkdtempSync(join(tmpdir(), "open-workspace-trust-"));
  const scriptPath = join(stage, `trust.${extension}`);
  try {
    writeFileSync(scriptPath, scriptContent, { mode: 0o700 });
    const elevated = platform === "win32" ? isWindowsElevated() : false;
    const { command, args } = localTrustCommand(platform, scriptPath, { elevated });
    console.log(`Installing local HTTPS root CA trust for ${ip} (SHA-256 ${fingerprint})...`);
    const ran = spawnSync(command, args, { stdio: "inherit" });
    if (ran.error) throw ran.error;
    // On Linux desktops, also enroll into user NSS DB (`~/.pki/nssdb`) when available so Chromium/Chrome trust immediately.
    if (platform === "linux" && ran.status === 0 && rootPemPath) {
      const nssdb = join(homedir(), ".pki", "nssdb");
      if (existsSync(nssdb)) {
        spawnSync("certutil", ["-d", `sql:${nssdb}`, "-A", "-t", "C,,", "-n", `Open Workspace local HTTPS (${ip})`, "-i", rootPemPath], {
          stdio: "ignore",
        });
      }
    }
    const trusted = isRootTrustedLocally({ sha1, fingerprint, platform });
    if (!trusted) {
      console.warn("Local HTTPS root trust was not completed. You can retry with `pnpm start --https --trust` or use Admin › HTTPS and device trust.");
    }
    return trusted;
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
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

  const selectedFeatures = resolveStartFeatures(root, { only: args.only, without: args.without });
  const selectedModules = selectedFeatures ? resolveServerModules(root, selectedFeatures) : undefined;

  const envFile = readEnvFile(join(root, ".env.local"));
  const customWebRoot = process.env.WORKSPACE_WEB_ROOT?.trim() || envFile.WORKSPACE_WEB_ROOT?.trim();
  const distIndex = join(root, "dist", "index.html");
  if (args.build || (!customWebRoot && !existsSync(distIndex))) {
    console.log("Building workspace web app...");
    await runPnpm(["build"], { cwd: root });
    // Ensure production module lists stay synchronized after build.
    writeModuleLists(root, { quiet: true, mode: "production" });
  }

  const freshDir = args.fresh ? uniqueFreshDir(root, ".data") : undefined;
  if (freshDir) mkdirSync(resolve(root, freshDir), { recursive: true });

  const configuredData = freshDir
    ?? process.env.WORKSPACE_DATA?.trim()
    ?? envFile.WORKSPACE_DATA?.trim()
    ?? ".data";
  const resolvedDataDir = resolve(root, configuredData);

  let lanInfo;
  let trustedLocally;
  if (args.https) {
    const candidateIp = args.ip ?? detectPrivateIpv4();
    if (!candidateIp && !existsSync(join(resolvedDataDir, "lan-https", "ip"))) {
      throw new Error("No private IPv4 LAN address found. Connect to a local network or pass --ip <PRIVATE_IPV4>.");
    }
    lanInfo = ensureLanHttps(root, {
      dataDir: resolvedDataDir,
      ip: candidateIp,
      explicitIp: Boolean(args.ip),
    });
    trustedLocally = isRootTrustedLocally(lanInfo);
    if (args.trust && !trustedLocally) {
      trustedLocally = installLocalRootTrust({
        root,
        dataDir: resolvedDataDir,
        ip: lanInfo.ip,
        fingerprint: lanInfo.fingerprint,
        sha1: lanInfo.sha1,
        rootPemPath: lanInfo.rootPemPath,
      });
    }
  }

  const host = args.https ? "127.0.0.1" : (process.env.HOST?.trim() || envFile.HOST?.trim() || "127.0.0.1");
  const envPort = process.env.PORT?.trim() || envFile.PORT?.trim();
  const probedPort = args.port === undefined && !envPort
    ? await findFreePort(DEFAULT_PORT_START, DEFAULT_PORT_END, host, lanInfo ? [lanInfo.ip] : [])
    : undefined;
  const apiPort = args.port ?? (envPort ? parsePort(envPort, "PORT") : probedPort);

  const companionPlan = shouldStartCompanions({
    args,
    env: process.env,
    envFile,
    selectedFeatures,
  });
  const companions = await startLocalCompanions({
    root,
    dataDir: resolvedDataDir,
    plan: companionPlan,
    env: process.env,
    envFile,
    apiPort,
    lanIp: lanInfo?.ip,
  });

  const externalCovers = Boolean(process.env.WORKSPACE_COVERS_URL?.trim() || envFile.WORKSPACE_COVERS_URL?.trim());
  const startCovers = shouldStartCoversCompanion({
    args,
    env: process.env,
    envFile,
    selectedFeatures,
  });
  const coversCompanion = startCovers
    ? await startLocalCoversCompanion({
      root,
      env: process.env,
      envFile,
      excludePorts: [apiPort].filter((p) => typeof p === "number"),
    })
    : { managed: false, ready: false, env: {}, children: [], stop() {} };

  const { env: childEnv, summary } = resolveStartEnv({
    args,
    env: process.env,
    envFile,
    port: probedPort,
    root,
    freshDir,
    lanIp: lanInfo?.ip,
    modules: selectedModules,
    companionEnv: { ...companions.env, ...coversCompanion.env },
  });

  const coversStatus = externalCovers
    ? "configured"
    : coversCompanion.ready
      ? "ready"
      : coversCompanion.installing
        ? "installing browser"
        : coversCompanion.managed
          ? "Forms ready"
          : (args.minimal || args.noCovers)
            ? "skipped"
            : undefined;

  const servicesSummary = formatServicesSummary({
    chatIncluded: !selectedFeatures || selectedFeatures.has("chat"),
    matrixConfigured: Boolean(process.env.WORKSPACE_CHAT_MATRIX_URL?.trim() || envFile.WORKSPACE_CHAT_MATRIX_URL?.trim()),
    meetIncluded: !selectedFeatures || selectedFeatures.has("meet") || selectedFeatures.has("rtc"),
    mediaReady: companions.mediaReady,
    callVoiceReady: companions.callVoiceReady,
    externalMedia: Boolean(process.env.WORKSPACE_RTC_MEDIA_URL?.trim() || envFile.WORKSPACE_RTC_MEDIA_URL?.trim()),
    minimal: Boolean(args.minimal || args.noMedia),
    coversStatus,
  });

  const displayData = summary.data.startsWith(root)
    ? (relative(root, summary.data) || ".")
    : summary.data;

  const serverArgs = ["--env-file-if-exists=.env.local", "--experimental-strip-types", "apps/api/src/main.ts"];
  if (args.https) serverArgs.push("--serve-lan-https");

  const server = spawn(
    process.execPath,
    serverArgs,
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
    console.log(`\n${formatBanner({
      ...summary,
      data: displayData,
      setupUrl,
      fingerprint: lanInfo?.fingerprint,
      trusted: trustedLocally,
      services: servicesSummary,
    })}\n`);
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

  const stopCompanions = (signal = "SIGTERM") => {
    coversCompanion.stop();
    for (const child of companions.children) {
      if (child.exitCode === null && !child.killed) {
        try { child.kill(signal); } catch {}
      }
    }
  };

  let closing = false;
  let forceExitTimer;
  const shutdown = (signal) => {
    if (closing) return;
    closing = true;
    if (bannerTimer) clearTimeout(bannerTimer);
    server.kill(signal);
    stopCompanions(signal);
    forceExitTimer = setTimeout(() => process.exit(0), 10_000);
    forceExitTimer.unref();
  };
  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.on(signal, () => shutdown(signal));
  }

  server.on("exit", (code) => {
    if (bannerTimer) clearTimeout(bannerTimer);
    if (forceExitTimer) clearTimeout(forceExitTimer);
    stopCompanions("SIGTERM");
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
