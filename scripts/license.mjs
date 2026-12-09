#!/usr/bin/env node
// Quick command to add, update, inspect, or clear a local deployment Univer license without touching tracked files.
// Supports Univer's official .zip archive (license.txt + licenseKey.txt), a .json file ({ license, licenseKey }),
// an extracted directory containing license.txt + licenseKey.txt, separate --license-file / --key-file paths, or stdin.
// Verifies the pair with the installed Univer SDKs before writing, updates .env.local atomically with mode 0600
// (and optionally <data>/license.json via --data), and never prints or echoes license secrets.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { mkdir, open, readFile, rename, rm, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import { inflateRawSync } from "node:zlib";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const MAX_ARCHIVE_BYTES = 256 * 1024;
const MAX_ENTRIES = 32;
const MAX_ENTRY_BYTES = 64 * 1024;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const MANAGED_HEADER = "# Deployment Univer license (managed by pnpm license:set; gitignored)";
const LICENSE_ENV_KEYS = new Set(["VITE_UNIVER_LICENSE", "UNIVER_LICENSE", "UNIVER_LICENSE_KEY"]);

function isZip(bytes) {
  return bytes.byteLength >= 22
    && bytes[0] === 0x50 && bytes[1] === 0x4b
    && ((bytes[2] === 0x03 && bytes[3] === 0x04) || (bytes[2] === 0x05 && bytes[3] === 0x06));
}

function isOsJunk(rawName) {
  const segments = rawName.replaceAll("\\", "/").split("/").filter(Boolean);
  if (!segments.length) return true;
  if (segments[0] === "__MACOSX") return true;
  const base = segments[segments.length - 1];
  return base === ".DS_Store" || base === "Thumbs.db" || base === "desktop.ini" || base.startsWith("._");
}

function safeEntryBase(rawName) {
  if (!rawName || rawName.length > 512 || CONTROL_CHAR_RE.test(rawName)) throw new Error("invalid");
  const normalized = rawName.replaceAll("\\", "/");
  if (normalized.endsWith("/")) return undefined;
  if (normalized.startsWith("/") || /^[A-Za-z]:/.test(normalized)) throw new Error("invalid");
  const segments = normalized.split("/");
  if (segments.length > 4) throw new Error("invalid");
  for (const segment of segments) {
    if (!segment || segment === "." || segment === ".." || /^[A-Za-z]:/.test(segment)) throw new Error("invalid");
  }
  return segments[segments.length - 1];
}

/** Extracts license.txt and licenseKey.txt from a Univer-issued ZIP archive with strict bounds. */
export function parseLicenseZip(bytes) {
  const invalid = () => new Error("Supply a Univer license ZIP (license.txt and licenseKey.txt) or JSON with nonempty license and licenseKey strings.");
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < 22 || bytes.byteLength > MAX_ARCHIVE_BYTES) throw invalid();
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let eocd = -1;
  const minOffset = Math.max(0, bytes.byteLength - 65557);
  for (let i = bytes.byteLength - 22; i >= minOffset; i--) {
    if (view.getUint32(i, true) === 0x06054b50 && i + 22 + view.getUint16(i + 20, true) === bytes.byteLength) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw invalid();
  const disk = view.getUint16(eocd + 4, true);
  const cdDisk = view.getUint16(eocd + 6, true);
  const entryCount = view.getUint16(eocd + 10, true);
  const cdSize = view.getUint32(eocd + 12, true);
  const cdOffset = view.getUint32(eocd + 16, true);
  if (disk !== 0 || cdDisk !== 0 || entryCount === 0 || entryCount > MAX_ENTRIES || cdOffset + cdSize > eocd) throw invalid();

  let license;
  let licenseKey;
  let cursor = cdOffset;
  const cdEnd = cdOffset + cdSize;
  for (let index = 0; index < entryCount; index++) {
    if (cursor + 46 > cdEnd || view.getUint32(cursor, true) !== 0x02014b50) throw invalid();
    const flags = view.getUint16(cursor + 8, true);
    const method = view.getUint16(cursor + 10, true);
    const compressedSize = view.getUint32(cursor + 20, true);
    const uncompressedSize = view.getUint32(cursor + 24, true);
    const nameLength = view.getUint16(cursor + 28, true);
    const extraLength = view.getUint16(cursor + 30, true);
    const commentLength = view.getUint16(cursor + 32, true);
    const localOffset = view.getUint32(cursor + 42, true);
    const entryEnd = cursor + 46 + nameLength + extraLength + commentLength;
    if (entryEnd > cdEnd || (flags & 0x1) !== 0) throw invalid();
    const name = Buffer.from(bytes.buffer, bytes.byteOffset + cursor + 46, nameLength).toString("utf8");
    cursor = entryEnd;

    if (isOsJunk(name)) continue;
    let base;
    try { base = safeEntryBase(name); } catch { throw invalid(); }
    if (!base) continue;
    const key = base.toLowerCase();
    if (key !== "license.txt" && key !== "licensekey.txt") continue;
    if (uncompressedSize === 0 || uncompressedSize > MAX_ENTRY_BYTES || compressedSize > bytes.byteLength) throw invalid();
    if (localOffset + 30 > bytes.byteLength || view.getUint32(localOffset, true) !== 0x04034b50) throw invalid();
    const localNameLength = view.getUint16(localOffset + 26, true);
    const localExtraLength = view.getUint16(localOffset + 28, true);
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    if (dataStart + compressedSize > bytes.byteLength) throw invalid();
    const compressed = bytes.subarray(dataStart, dataStart + compressedSize);

    let out;
    try {
      if (method === 0) {
        if (compressed.byteLength !== uncompressedSize) throw invalid();
        out = Buffer.from(compressed);
      } else if (method === 8) {
        out = inflateRawSync(compressed, { maxOutputLength: MAX_ENTRY_BYTES });
        if (out.byteLength !== uncompressedSize) throw invalid();
      } else {
        throw invalid();
      }
    } catch {
      throw invalid();
    }
    const text = out.toString("utf8").trim();
    if (!text) throw invalid();
    if (key === "license.txt") {
      if (license !== undefined) throw invalid();
      license = text;
    } else {
      if (licenseKey !== undefined) throw invalid();
      licenseKey = text;
    }
  }
  if (!license || !licenseKey) throw invalid();
  return { license, licenseKey, browserLicense: license };
}

/** Parses license bytes or JSON text without ever echoing input on failure. */
export function parseLicenseInput(input) {
  if (input instanceof Uint8Array && isZip(input)) return parseLicenseZip(input);
  const text = input instanceof Uint8Array ? Buffer.from(input).toString("utf8") : String(input ?? "");
  let parsed;
  try { parsed = JSON.parse(text); } catch { /* Do not echo secret input. */ }
  const license = typeof parsed?.license === "string" ? parsed.license.trim() : "";
  const licenseKey = typeof parsed?.licenseKey === "string" ? parsed.licenseKey.trim() : "";
  const browserLicense = typeof parsed?.browserLicense === "string" && parsed.browserLicense.trim()
    ? parsed.browserLicense.trim()
    : license;
  if (!license || !licenseKey || /[\r\n]/.test(license) || /[\r\n]/.test(licenseKey) || /[\r\n]/.test(browserLicense)) {
    throw new Error("Supply a Univer license ZIP (license.txt and licenseKey.txt) or JSON with nonempty single-line license and licenseKey strings.");
  }
  return { license, licenseKey, browserLicense };
}

/** Reads a Univer license pair from a ZIP file, JSON file, extracted directory, or explicit file paths. */
export async function readLicenseSource({ file, licenseFile, keyFile, browserLicenseFile, stdinBytes }) {
  if (licenseFile || keyFile) {
    if (!licenseFile || !keyFile) throw new Error("Supply both --license-file and --key-file together.");
    const license = (await readFile(resolve(licenseFile), "utf8")).trim();
    const licenseKey = (await readFile(resolve(keyFile), "utf8")).trim();
    const browserLicense = browserLicenseFile ? (await readFile(resolve(browserLicenseFile), "utf8")).trim() : license;
    if (!license || !licenseKey || !browserLicense || /[\r\n]/.test(license) || /[\r\n]/.test(licenseKey) || /[\r\n]/.test(browserLicense)) {
      throw new Error("License files must each contain a nonempty single-line value.");
    }
    return { license, licenseKey, browserLicense };
  }
  if (file) {
    const target = resolve(file);
    let info;
    try { info = await stat(target); } catch { throw new Error(`License path not found: ${file}`); }
    if (info.isDirectory()) {
      const licPath = join(target, "license.txt");
      const keyPath = join(target, "licenseKey.txt");
      if (!existsSync(licPath) || !existsSync(keyPath)) {
        throw new Error(`Directory ${file} must contain both license.txt and licenseKey.txt.`);
      }
      return readLicenseSource({ licenseFile: licPath, keyFile: keyPath, browserLicenseFile });
    }
    const bytes = await readFile(target);
    const pair = parseLicenseInput(bytes);
    if (browserLicenseFile) {
      const customBrowser = (await readFile(resolve(browserLicenseFile), "utf8")).trim();
      if (!customBrowser || /[\r\n]/.test(customBrowser)) throw new Error("Browser license file must contain a nonempty single-line value.");
      pair.browserLicense = customBrowser;
    }
    return pair;
  }
  if (stdinBytes !== undefined) {
    return parseLicenseInput(stdinBytes);
  }
  throw new Error("Supply a Univer license .zip, .json, directory, --license-file/--key-file, or --stdin.");
}

/** Writes text atomically with owner-only permissions (0600). */
async function writePrivateAtomic(filePath, content) {
  await mkdir(dirname(filePath), { recursive: true });
  const temp = join(dirname(filePath), `.license-tmp-${randomUUID()}`);
  const handle = await open(temp, "wx", 0o600);
  try {
    await handle.writeFile(content, "utf8");
    await handle.sync();
    await handle.close();
    await rename(temp, filePath);
  } finally {
    await handle.close().catch(() => undefined);
    await rm(temp, { force: true });
  }
}

/**
 * Updates VITE_UNIVER_LICENSE, UNIVER_LICENSE and UNIVER_LICENSE_KEY in a dotenv file while preserving
 * every other setting and comment untouched. Refuses to overwrite .env.example.
 */
export async function writeEnvLicense(envFilePath, pair) {
  const target = resolve(envFilePath);
  if (target.endsWith(".env.example")) {
    throw new Error("Refusing to write deployment license secrets into .env.example.");
  }
  let existing = "";
  try { existing = await readFile(target, "utf8"); } catch (error) { if (error.code !== "ENOENT") throw error; }
  const kept = existing
    .split(/\r?\n/)
    .filter((line) => {
      const trimmed = line.trim();
      if (trimmed === MANAGED_HEADER) return false;
      const match = /^([A-Za-z_][A-Za-z0-9_]*)=/.exec(trimmed);
      return !(match && LICENSE_ENV_KEYS.has(match[1]));
    });
  while (kept.length && kept[kept.length - 1] === "") kept.pop();
  const block = [
    ...(kept.length ? [...kept, ""] : []),
    MANAGED_HEADER,
    `VITE_UNIVER_LICENSE=${pair.browserLicense}`,
    `UNIVER_LICENSE=${pair.license}`,
    `UNIVER_LICENSE_KEY=${pair.licenseKey}`,
    "",
  ].join("\n");
  await writePrivateAtomic(target, block);
  return target;
}

/** Removes managed Univer license variables from a dotenv file while preserving all other lines. */
export async function clearEnvLicense(envFilePath) {
  const target = resolve(envFilePath);
  if (target.endsWith(".env.example")) {
    throw new Error("Refusing to modify .env.example.");
  }
  let existing;
  try { existing = await readFile(target, "utf8"); } catch (error) { if (error.code === "ENOENT") return { changed: false, removedFile: false }; throw error; }
  const lines = existing.split(/\r?\n/);
  let changed = false;
  const kept = lines.filter((line) => {
    const trimmed = line.trim();
    if (trimmed === MANAGED_HEADER) { changed = true; return false; }
    const match = /^([A-Za-z_][A-Za-z0-9_]*)=/.exec(trimmed);
    if (match && LICENSE_ENV_KEYS.has(match[1])) { changed = true; return false; }
    return true;
  });
  if (!changed) return { changed: false, removedFile: false };
  while (kept.length && kept[kept.length - 1] === "") kept.pop();
  if (!kept.length) {
    await rm(target, { force: true });
    return { changed: true, removedFile: true };
  }
  await writePrivateAtomic(target, `${kept.join("\n")}\n`);
  return { changed: true, removedFile: false };
}

/** Writes <dataDir>/license.json atomically with mode 0600 for `open-workspace start`. */
export async function writeDataLicense(dataDir, pair) {
  const dir = resolve(dataDir);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const target = join(dir, "license.json");
  await writePrivateAtomic(target, `${JSON.stringify({ license: pair.license, licenseKey: pair.licenseKey })}\n`);
  return target;
}

/** Verifies a license pair against the installed Univer server and browser SDKs without exposing secrets. */
export async function verifyWithSdk(pair) {
  // Import Univer packages sequentially to avoid Node's CJS/ESM require(esm) race on shared lodash-es.
  const { getExportQuota } = await import("@univerjs-pro/exchange-node");
  const { UniverCollabService } = await import("@univerjs-pro/collaboration-service");
  const { IConfigService, Univer } = await import("@univerjs/core");
  const { getLicenseInfo, isFeatureAuthorized, LS_CONFIG_KEY, UniverLicensePlugin } = await import("@univerjs-pro/license");

  let exportQuota;
  try {
    exportQuota = await getExportQuota({ license: pair.license, licenseKey: pair.licenseKey });
  } catch {
    exportQuota = { licenseStatus: "invalid", limit: null, remaining: null, expiresAt: null };
  }

  let collabStatus = "invalid";
  let nodesLimit = 1;
  let expiresAt = exportQuota?.expiresAt ?? null;
  const service = new UniverCollabService({
    dbAdapter: /** @type {any} */ ({}),
    runtime: { execution: { mode: "in-process" } },
    license: pair.license,
    licenseKey: pair.licenseKey,
  });
  try {
    collabStatus = service.license.status;
    nodesLimit = service.license.nodesLimit;
    expiresAt = service.license.expiresAt ?? expiresAt;
  } finally {
    await service.dispose();
  }

  let browserLocalValid = false;
  let browserLanValid = false;
  let domains = [];
  const univer = new Univer();
  try {
    univer.registerPlugin(UniverLicensePlugin, { license: pair.browserLicense });
    const injector = univer.__getInjector();
    const cfg = injector.get(IConfigService).getConfig(LS_CONFIG_KEY);
    const previousLocation = globalThis.location;
    try {
      globalThis.location = /** @type {any} */ ({ hostname: "localhost" });
      const localInfo = getLicenseInfo(pair.browserLicense, cfg?.pbk);
      browserLocalValid = Boolean(localInfo.valid && isFeatureAuthorized(injector, "sf"));
      domains = Array.isArray(localInfo.message?.dm) ? localInfo.message.dm : [];

      globalThis.location = /** @type {any} */ ({ hostname: "192.168.1.100" });
      const lanInfo = getLicenseInfo(pair.browserLicense, cfg?.pbk);
      browserLanValid = Boolean(lanInfo.valid && isFeatureAuthorized(injector, "sf"));
    } finally {
      if (previousLocation === undefined) delete globalThis.location;
      else globalThis.location = previousLocation;
    }
  } finally {
    univer.dispose();
  }

  const valid = collabStatus === "valid" && exportQuota?.licenseStatus === "valid";
  return {
    valid,
    status: collabStatus,
    expiresAt,
    nodesLimit,
    exportLimit: exportQuota?.limit ?? null,
    browser: {
      localValid: browserLocalValid,
      lanValid: browserLanValid,
      domains,
    },
  };
}

/** Reads the bundled development license files without printing them. */
async function readBundledDevLicense(root = ROOT) {
  const [webText, serverText] = await Promise.all([
    readFile(join(root, "platform/core/src/license.ts"), "utf8"),
    readFile(join(root, "platform/server-core/src/license.ts"), "utf8"),
  ]);
  const extract = (text, name) => text.match(new RegExp(`export const ${name}\\s*=\\s*"([^"]+)"`))?.[1] ?? "";
  return {
    browserLicense: extract(webText, "UNIVER_LICENSE"),
    license: extract(serverText, "UNIVER_LICENSE"),
    licenseKey: extract(serverText, "UNIVER_LICENSE_KEY"),
  };
}

/** Reads the currently active license source for status reporting (env file -> data dir -> bundled dev). */
export async function resolveActiveLicense({ root = ROOT, envFile = join(ROOT, ".env.local"), dataDir } = {}) {
  const resolvedEnv = resolve(envFile);
  if (existsSync(resolvedEnv)) {
    const parsed = parseEnv(await readFile(resolvedEnv, "utf8"));
    const license = parsed.UNIVER_LICENSE?.trim() || "";
    const licenseKey = parsed.UNIVER_LICENSE_KEY?.trim() || "";
    const browserLicense = parsed.VITE_UNIVER_LICENSE?.trim() || "";
    if (license || licenseKey || browserLicense) {
      if (Boolean(license) !== Boolean(licenseKey)) {
        throw new Error(`${envFile} sets only one of UNIVER_LICENSE and UNIVER_LICENSE_KEY. Set both or run pnpm license:clear.`);
      }
      const dev = await readBundledDevLicense(root);
      return {
        source: "env-file",
        path: resolvedEnv,
        pair: {
          license: license || dev.license,
          licenseKey: licenseKey || dev.licenseKey,
          browserLicense: browserLicense || license || dev.browserLicense,
        },
      };
    }
  }
  if (dataDir) {
    const dataLicense = join(resolve(dataDir), "license.json");
    if (existsSync(dataLicense)) {
      const pair = parseLicenseInput(await readFile(dataLicense, "utf8"));
      return { source: "data-dir", path: dataLicense, pair };
    }
  }
  return { source: "development", path: join(root, "platform/server-core/src/license.ts"), pair: await readBundledDevLicense(root) };
}

/** Parses CLI arguments for `scripts/license.mjs`. */
export function parseLicenseArgs(argv = []) {
  const args = argv.filter((item) => item !== "--");
  let command;
  const options = {
    help: false,
    file: undefined,
    licenseFile: undefined,
    keyFile: undefined,
    browserLicenseFile: undefined,
    envFile: join(ROOT, ".env.local"),
    data: undefined,
    stdin: false,
    verify: true,
    build: false,
    json: false,
  };

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "-h" || arg === "--help") { options.help = true; continue; }
    if (!command && ["set", "status", "clear", "help"].includes(arg)) {
      command = arg;
      continue;
    }
    if (arg === "--file" || arg === "-f") { options.file = args[++i]; continue; }
    if (arg.startsWith("--file=")) { options.file = arg.slice("--file=".length); continue; }
    if (arg === "--license-file") { options.licenseFile = args[++i]; continue; }
    if (arg.startsWith("--license-file=")) { options.licenseFile = arg.slice("--license-file=".length); continue; }
    if (arg === "--key-file") { options.keyFile = args[++i]; continue; }
    if (arg.startsWith("--key-file=")) { options.keyFile = arg.slice("--key-file=".length); continue; }
    if (arg === "--browser-license-file") { options.browserLicenseFile = args[++i]; continue; }
    if (arg.startsWith("--browser-license-file=")) { options.browserLicenseFile = arg.slice("--browser-license-file=".length); continue; }
    if (arg === "--target" || arg === "--dotenv") { options.envFile = args[++i]; continue; }
    if (arg.startsWith("--target=")) { options.envFile = arg.slice("--target=".length); continue; }
    if (arg.startsWith("--dotenv=")) { options.envFile = arg.slice("--dotenv=".length); continue; }
    if (arg === "--data") { options.data = args[++i]; continue; }
    if (arg.startsWith("--data=")) { options.data = arg.slice("--data=".length); continue; }
    if (arg === "--stdin") { options.stdin = true; continue; }
    if (arg === "--no-verify") { options.verify = false; continue; }
    if (arg === "--build") { options.build = true; continue; }
    if (arg === "--json") { options.json = true; continue; }
    if (!arg.startsWith("-") && !options.file && (command === "set" || !command)) {
      command ??= "set";
      options.file = arg;
      continue;
    }
    throw new Error(`Unknown option: ${arg}. Run \`pnpm license --help\` for usage.`);
  }
  return { command: command ?? (options.help ? "help" : "status"), options };
}

export function formatHelp() {
  return [
    "Usage: pnpm license <set|status|clear> [options]",
    "",
    "Quickly add, update, inspect, or clear a local Univer deployment license.",
    "Secrets are written to git-ignored .env.local (mode 0600) and never printed.",
    "",
    "Commands:",
    "  pnpm license:set <file-or-dir>   Add or update license from a Univer .zip, .json, or folder",
    "  pnpm license:status              Show active license source, expiry, node limit and LAN scope",
    "  pnpm license:clear               Remove deployment license from .env.local (revert to dev)",
    "",
    "Options for set:",
    "  --file <path>                    Path to Univer .zip, .json, or folder with license.txt + licenseKey.txt",
    "  --license-file <path>            Path to license.txt (pair with --key-file)",
    "  --key-file <path>                Path to licenseKey.txt (pair with --license-file)",
    "  --browser-license-file <path>    Optional separate browser license file for VITE_UNIVER_LICENSE",
    "  --stdin                          Read license JSON or ZIP from standard input",
    "  --target <path>                  Target dotenv file (default: .env.local)",
    "  --data <dir>                     Also write <dir>/license.json (mode 0600) for open-workspace start",
    "  --build                          Rebuild dist/ after saving so static assets embed the updated license",
    "  --no-verify                      Skip SDK verification before writing",
    "  --json                           Print machine-readable status (never prints secrets)",
  ].join("\n");
}

function formatSummaryLine(report) {
  const nodes = report.nodesLimit === null ? "unlimited nodes" : `${report.nodesLimit} node${report.nodesLimit === 1 ? "" : "s"}`;
  const exportsText = report.exportLimit === null ? "unlimited exports" : `${report.exportLimit} exports/period`;
  const expiry = report.expiresAt ? `expires ${String(report.expiresAt).slice(0, 10)}` : "no expiry reported";
  const hostScope = report.browser.lanValid
    ? "any host (including 192.168.x.x / LAN)"
    : report.browser.localValid
      ? `restricted (${report.browser.domains.join(", ") || "localhost, 127.0.0.1"})`
      : "browser token invalid";
  return [
    `  Status:   ${report.status} (${expiry})`,
    `  Server:   ${nodes} · ${exportsText}`,
    `  Browser:  ${hostScope}`,
  ].join("\n");
}

function runPnpmBuild(root = ROOT) {
  return new Promise((resolveRun, rejectRun) => {
    const execPath = process.env.npm_execpath;
    const isJs = Boolean(execPath && /\.(c|m)?js$/i.test(execPath));
    const child = isJs
      ? spawn(process.execPath, [execPath, "build"], { cwd: root, stdio: "inherit" })
      : spawn(process.platform === "win32" ? "pnpm.cmd" : "pnpm", ["build"], { cwd: root, stdio: "inherit", shell: process.platform === "win32" });
    child.once("error", rejectRun);
    child.once("exit", (code, signal) => {
      if (code === 0) resolveRun();
      else rejectRun(new Error(`pnpm build failed${signal ? ` (${signal})` : ` with exit code ${code ?? 1}`}.`));
    });
  });
}

async function readStdinBytes() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return Buffer.concat(chunks);
}

function isDistStale(envFilePath, root = ROOT) {
  const distIndex = join(root, "dist", "index.html");
  if (!existsSync(distIndex) || !existsSync(envFilePath)) return false;
  try {
    return statSync(envFilePath).mtimeMs > statSync(distIndex).mtimeMs;
  } catch {
    return false;
  }
}

async function main() {
  const { command, options } = parseLicenseArgs(process.argv.slice(2));
  if (command === "help" || options.help) {
    console.log(formatHelp());
    return;
  }

  if (command === "status") {
    const active = await resolveActiveLicense({ envFile: options.envFile, dataDir: options.data });
    const report = await verifyWithSdk(active.pair);
    const distStale = active.source === "env-file" && isDistStale(active.path);
    if (options.json) {
      console.log(JSON.stringify({ source: active.source, path: active.path, distStale, ...report }, null, 2));
      return;
    }
    console.log(`Univer license (${active.source}: ${active.path})`);
    console.log(formatSummaryLine(report));
    if (distStale) {
      console.log("  Note:     dist/ was built before .env.local changed. Run `pnpm build` (or `pnpm start --https --build`) to refresh static assets.");
    }
    return;
  }

  if (command === "clear") {
    const envResult = await clearEnvLicense(options.envFile);
    let removedData = false;
    if (options.data) {
      const dataFile = join(resolve(options.data), "license.json");
      if (existsSync(dataFile)) {
        await rm(dataFile, { force: true });
        removedData = true;
      }
    }
    if (options.json) {
      console.log(JSON.stringify({ cleared: envResult.changed || removedData, env: envResult, removedData }, null, 2));
      return;
    }
    if (envResult.changed || removedData) {
      console.log("Removed deployment Univer license. The workspace will use the bundled localhost development license after restart.");
    } else {
      console.log("No deployment Univer license was configured.");
    }
    return;
  }

  if (command === "set") {
    const stdinBytes = options.stdin ? await readStdinBytes() : undefined;
    const pair = await readLicenseSource({
      file: options.file,
      licenseFile: options.licenseFile,
      keyFile: options.keyFile,
      browserLicenseFile: options.browserLicenseFile,
      stdinBytes,
    });
    const report = options.verify ? await verifyWithSdk(pair) : undefined;
    if (report && !report.valid) {
      throw new Error(`Univer SDK rejected this license (status: ${report.status}). Existing configuration was left unchanged.`);
    }
    const envTarget = await writeEnvLicense(options.envFile, pair);
    const dataTarget = options.data ? await writeDataLicense(options.data, pair) : undefined;
    if (options.build) {
      await runPnpmBuild();
    }
    if (options.json) {
      console.log(JSON.stringify({
        saved: true,
        envFile: envTarget,
        ...(dataTarget ? { dataFile: dataTarget } : {}),
        rebuilt: options.build,
        ...(report ? { verification: report } : {}),
      }, null, 2));
      return;
    }
    console.log(`Saved Univer license to ${envTarget} (mode 0600, gitignored)${dataTarget ? ` and ${dataTarget}` : ""}.`);
    if (report) console.log(formatSummaryLine(report));
    if (!options.build && existsSync(join(ROOT, "dist", "index.html"))) {
      console.log("  Next:     Restart the server to apply. Pass --build (or run `pnpm start --https --build`) to refresh dist/.");
    } else if (!options.build) {
      console.log("  Next:     Start or restart the server (for example `pnpm start --https` or `pnpm dev`).");
    }
    return;
  }

  throw new Error(`Unknown command: ${command}. Run \`pnpm license --help\` for usage.`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
