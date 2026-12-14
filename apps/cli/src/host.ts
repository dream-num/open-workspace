import { randomUUID, X509Certificate } from "node:crypto";
import { inflateRawSync } from "node:zlib";
import { existsSync } from "node:fs";
import { mkdir, open, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { isIP } from "node:net";
import { homedir } from "node:os";
import { extname, join, resolve } from "node:path";
import {
  exportLanRoot, lanTrustArtifact, lanTrustCommands, openLanEnrollment,
  type EnrollmentFormat,
} from "@open-workspace/server-core/tls/enrollment";
import { initializeLanHttps, readLanAddress, renewLanHttps, selectTlsMode, type TlsModeSelection } from "@open-workspace/server-core/tls/lan";
import { renderEnrollmentQrSvg } from "@open-workspace/server-core/tls/qr";
import { CliError, exitCodes, type Terminal } from "./cli.ts";

/*
 * Single-machine host operations for `ows` (BP41; OPS-001 to OPS-006):
 *
 *   ows install [--data DIR] [--port PORT] [--ip PRIVATE_IPV4 | --domain DOMAIN]
 *                          [--platform linux|darwin|win32] [--user ACCOUNT] [--env-file FILE]
 *                          [--https-port PORT] [--media-ports FIRST-LAST] [--dry-run] [--json]
 *   ows upgrade [--check | --rollback | status] [--data DIR] [--backup-dir DIR]
 *                          [--key-file FILE] [--mail-dir DIR] [--to-version VERSION]
 *                          [--apply-command CMD] [--health-url URL] [--dry-run] [--json]
 *   ows license set [--data DIR] [--file FILE]
 *   ows firewall [rules|show] [--backend auto|ufw|firewalld|windows|pf]
 *                           [--https-port 443] [--media-ports 44000-44099]
 *                           [--ip PRIVATE_IP] [--subnet CIDR] [--interface IFACE] [--json]
 *   ows https init --ip PRIVATE_IPV4 [--extra-ip IP] [--hostname NAME] [--data DIR] [--json]
 *   ows https renew [--data DIR]
 *   ows https export --out FILE [--data DIR]
 *   ows https trust --os macos|windows|linux [--out FILE] [--data DIR]
 *   ows https enroll --out FILE.svg [--format cer|crt|mobileconfig|ps1|sh|command] [--port PORT] [--data DIR]
 */

export type HostPlatform = "linux" | "darwin" | "win32";
export type FirewallBackend = "ufw" | "firewalld" | "windows" | "pf";

const usageError = (message: string) => new CliError(message, exitCodes.usage);

function option(args: string[], name: string): string | undefined {
  const prefix = `${name}=`;
  const at = args.findIndex(entry => entry === name || entry.startsWith(prefix));
  if (at < 0) return undefined;
  if (args[at]!.startsWith(prefix)) {
    const value = args[at]!.slice(prefix.length);
    if (value === "") throw usageError(`${name} needs a value.`);
    args.splice(at, 1);
    return value;
  }
  const value = args[at + 1];
  if (value === undefined || value.startsWith("--")) throw usageError(`${name} needs a value.`);
  args.splice(at, 2);
  return value;
}

function multiOption(args: string[], name: string): string[] {
  const values: string[] = [];
  for (;;) {
    const found = option(args, name);
    if (found === undefined) break;
    for (const part of found.split(",")) {
      const trimmed = part.trim();
      if (trimmed) values.push(trimmed);
    }
  }
  return values;
}

function flag(args: string[], name: string): boolean {
  let found = false;
  for (let at = args.indexOf(name); at >= 0; at = args.indexOf(name)) {
    args.splice(at, 1);
    found = true;
  }
  return found;
}

const wantsHelp = (args: string[]) => args.includes("--help") || args.includes("-h");

const hostHelp: Record<string, string> = {
  install: `Usage: ows install [--data <dir>] [--port <port>] [--ip <private-ipv4> | --domain <fqdn>] [--extra-ip <ip>] [--hostname <name>] [--platform linux|darwin|win32] [--user <account>] [--env-file <file>] [--https-port <port>] [--media-ports <first-last>] [--backend auto|ufw|firewalld|windows|pf] [--dry-run] [--json]

Prepare a single-machine installation: local CA or ACME TLS plan, OS service definition (systemd, launchd, or Windows PowerShell helper), and host firewall rules.`,
  license: `Usage: ows license set [--data <dir>] [--file <file>] [--json]

Store a Univer deployment license pair (.zip with license.txt + licenseKey.txt, or .json with license and licenseKey) into <data>/license.json (mode 0600) without printing secrets.
Pipe JSON via stdin when omitting --file.`,
  firewall: `Usage: ows firewall [rules|show] [--backend auto|ufw|firewalld|windows|pf] [--https-port <port>] [--media-ports <first-last>] [--ip <ip>] [--subnet <cidr>] [--interface <iface>] [--json]

Output host firewall rules for HTTPS (TCP, default 443) and Meet media (UDP, default 44000-44099).`,
  https: `Usage: ows https <init|renew|export|trust|enroll> [options]

Subcommands:
  ows https init --ip <private-ipv4> [--extra-ip <ip>] [--hostname <name>] [--data <dir>] [--json]
  ows https renew [--data <dir>] [--json]
  ows https export --out <file.cer|.crt|.mobileconfig|.ps1|.command|.sh> [--data <dir>] [--json]
  ows https trust --os macos|windows|linux|ios|android [--out <file>] [--data <dir>] [--json]
  ows https enroll --out <file.svg> [--format cer|crt|mobileconfig|ps1|command|sh] [--port <port>] [--data <dir>] [--json]`,
  "https init": `Usage: ows https init --ip <private-ipv4> [--extra-ip <ip>] [--hostname <name>] [--data <dir>] [--json]

Initialize the local HTTPS certificate authority and IP-restricted intermediate issuer for a private LAN IPv4 address.`,
  "https renew": `Usage: ows https renew [--data <dir>] [--json]

Renew the local LAN HTTPS leaf certificate immediately. A running LAN listener reloads it automatically.`,
  "https export": `Usage: ows https export --out <file> [--data <dir>] [--json]

Export the public root CA certificate or OS trust helper (.cer, .crt, .mobileconfig, .ps1, .command, .sh).`,
  "https trust": `Usage: ows https trust --os macos|windows|linux|ios|android [--out <file>] [--data <dir>] [--json]

Generate a one-click OS trust script or certificate profile for the local LAN HTTPS root CA.`,
  "https enroll": `Usage: ows https enroll --out <file.svg> [--format cer|crt|mobileconfig|ps1|command|sh] [--port <port>] [--data <dir>] [--json]

Write a one-time phone/device enrollment QR code SVG and start a temporary LAN HTTP transfer listener (5 minutes or 1 download).`,
  upgrade: `Usage: ows upgrade [--check | --rollback | status] [--data <dir>] [--backup-dir <dir>] [--key-file <file>] [--secret-key-file <file>] [--mail-dir <dir>] [--journal <file>] [--from <backup-dir>] [--from-version <ver>] [--to-version <ver>] [--apply-command <cmd>] [--health-url <url>] [--dry-run] [--json]

Run pre-upgrade readiness checks (--check), apply a checkpointed upgrade with automatic rollback on failure, inspect upgrade status (status), or restore the pre-upgrade checkpoint (--rollback).`,
};

async function requireLanAddress(data: string): Promise<string> {
  try {
    return await readLanAddress(data);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
      throw new CliError(`LAN HTTPS is not initialized in ${data}.`, exitCodes.not_configured, {
        hint: `Run ows https init --ip <private-ipv4> --data ${data} first.`,
      });
    }
    throw error;
  }
}

function nothingElse(args: string[]) {
  if (args.length) throw usageError(`${args.join(" ")} is not understood here. ows help lists the commands.`);
}

function parsePort(value: string | undefined, fallback: number, label: string): number {
  if (value === undefined) return fallback;
  if (!/^\d+$/.test(value)) throw usageError(`${label} must be a port number between 1 and 65535.`);
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw usageError(`${label} must be between 1 and 65535.`);
  return port;
}

export function parsePortRange(value: string | undefined, fallback = "44000-44099"): { first: number; last: number } {
  const raw = (value ?? fallback).trim();
  const match = /^(\d+)(?:-(\d+))?$/.exec(raw);
  if (!match) throw usageError("Media UDP port range must be PORT or FIRST-LAST (for example 44000-44099).");
  const first = Number(match[1]);
  const last = Number(match[2] ?? match[1]);
  if (!Number.isInteger(first) || !Number.isInteger(last) || first < 1024 || last > 65535 || last < first) {
    throw usageError("Media UDP port range must be between 1024 and 65535 with first <= last.");
  }
  return { first, last };
}

function defaultDataDir(explicit: string | undefined, env: Record<string, string | undefined>, cwd?: string) {
  const chosen = explicit ?? env.WORKSPACE_DATA ?? join(homedir(), ".open-workspace");
  return resolve(cwd ?? ".", chosen);
}

const MAX_LICENSE_ARCHIVE_BYTES = 256 * 1024;
const MAX_LICENSE_ENTRIES = 32;
const MAX_LICENSE_ENTRY_BYTES = 64 * 1024;
const LICENSE_CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

function isZipBytes(bytes: Uint8Array): boolean {
  return bytes.byteLength >= 22
    && bytes[0] === 0x50 && bytes[1] === 0x4b
    && ((bytes[2] === 0x03 && bytes[3] === 0x04) || (bytes[2] === 0x05 && bytes[3] === 0x06));
}

function parseLicenseZip(bytes: Uint8Array): { license: string; licenseKey: string } {
  if (bytes.byteLength < 22 || bytes.byteLength > MAX_LICENSE_ARCHIVE_BYTES) {
    throw new CliError("Supply a Univer license ZIP (license.txt and licenseKey.txt) or JSON with nonempty license and licenseKey strings.", exitCodes.invalid_input);
  }
  const fail = () => new CliError("Supply a Univer license ZIP (license.txt and licenseKey.txt) or JSON with nonempty license and licenseKey strings.", exitCodes.invalid_input);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let eocd = -1;
  const minOffset = Math.max(0, bytes.byteLength - 65557);
  for (let i = bytes.byteLength - 22; i >= minOffset; i--) {
    if (view.getUint32(i, true) === 0x06054b50 && i + 22 + view.getUint16(i + 20, true) === bytes.byteLength) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw fail();
  const disk = view.getUint16(eocd + 4, true);
  const cdDisk = view.getUint16(eocd + 6, true);
  const entryCount = view.getUint16(eocd + 10, true);
  const cdSize = view.getUint32(eocd + 12, true);
  const cdOffset = view.getUint32(eocd + 16, true);
  if (disk !== 0 || cdDisk !== 0 || entryCount === 0 || entryCount > MAX_LICENSE_ENTRIES || cdOffset + cdSize > eocd) throw fail();

  let license: string | undefined;
  let licenseKey: string | undefined;
  let cursor = cdOffset;
  const cdEnd = cdOffset + cdSize;
  for (let index = 0; index < entryCount; index++) {
    if (cursor + 46 > cdEnd || view.getUint32(cursor, true) !== 0x02014b50) throw fail();
    const flags = view.getUint16(cursor + 8, true);
    const method = view.getUint16(cursor + 10, true);
    const compressedSize = view.getUint32(cursor + 20, true);
    const uncompressedSize = view.getUint32(cursor + 24, true);
    const nameLength = view.getUint16(cursor + 28, true);
    const extraLength = view.getUint16(cursor + 30, true);
    const commentLength = view.getUint16(cursor + 32, true);
    const localOffset = view.getUint32(cursor + 42, true);
    const entryEnd = cursor + 46 + nameLength + extraLength + commentLength;
    if (entryEnd > cdEnd || (flags & 0x1) !== 0) throw fail();
    const name = Buffer.from(bytes.buffer, bytes.byteOffset + cursor + 46, nameLength).toString("utf8");
    cursor = entryEnd;

    const normalized = name.replaceAll("\\", "/");
    const nonEmpty = normalized.split("/").filter(Boolean);
    const baseName = nonEmpty[nonEmpty.length - 1] ?? "";
    if (!nonEmpty.length || nonEmpty[0] === "__MACOSX" || baseName === ".DS_Store" || baseName === "Thumbs.db" || baseName === "desktop.ini" || baseName.startsWith("._")) continue;
    if (normalized.endsWith("/")) continue;
    if (name.length > 512 || LICENSE_CONTROL_CHAR_RE.test(name) || normalized.startsWith("/") || /^[A-Za-z]:/.test(normalized)) throw fail();
    const segments = normalized.split("/");
    if (segments.length > 4 || segments.some(segment => !segment || segment === "." || segment === ".." || /^[A-Za-z]:/.test(segment))) throw fail();

    const key = baseName.toLowerCase();
    if (key !== "license.txt" && key !== "licensekey.txt") continue;
    if (uncompressedSize === 0 || uncompressedSize > MAX_LICENSE_ENTRY_BYTES || compressedSize > bytes.byteLength) throw fail();
    if (localOffset + 30 > bytes.byteLength || view.getUint32(localOffset, true) !== 0x04034b50) throw fail();
    const localNameLength = view.getUint16(localOffset + 26, true);
    const localExtraLength = view.getUint16(localOffset + 28, true);
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    if (dataStart + compressedSize > bytes.byteLength) throw fail();
    const compressed = bytes.subarray(dataStart, dataStart + compressedSize);

    let out: Buffer;
    try {
      if (method === 0) {
        if (compressed.byteLength !== uncompressedSize) throw fail();
        out = Buffer.from(compressed);
      } else if (method === 8) {
        out = inflateRawSync(compressed, { maxOutputLength: MAX_LICENSE_ENTRY_BYTES });
        if (out.byteLength !== uncompressedSize) throw fail();
      } else {
        throw fail();
      }
    } catch {
      throw fail();
    }
    const text = out.toString("utf8").trim();
    if (!text) throw fail();
    if (key === "license.txt") {
      if (license !== undefined) throw fail();
      license = text;
    } else {
      if (licenseKey !== undefined) throw fail();
      licenseKey = text;
    }
  }
  if (!license || !licenseKey) throw fail();
  return { license, licenseKey };
}

/** Validate a deployment license JSON payload without ever echoing secrets on failure. */
export function parseLicenseJson(text: string): { license: string; licenseKey: string } {
  let value: unknown;
  try { value = JSON.parse(text); } catch { /* One sanitized error message without echoing input. */ }
  const record = value as Record<string, unknown> | null;
  if (!record || typeof record !== "object" || typeof record.license !== "string" || !record.license.trim() ||
      typeof record.licenseKey !== "string" || !record.licenseKey.trim()) {
    throw new CliError("Supply JSON with nonempty license and licenseKey strings.", exitCodes.invalid_input);
  }
  return { license: record.license.trim(), licenseKey: record.licenseKey.trim() };
}

/** Store the deployment license pair (from JSON or a Univer ZIP archive) atomically with owner-only permissions (0600). */
export async function saveDeploymentLicense(dataDir: string, input: string | Uint8Array): Promise<string> {
  const pair = input instanceof Uint8Array && isZipBytes(input)
    ? parseLicenseZip(input)
    : parseLicenseJson(input instanceof Uint8Array ? Buffer.from(input).toString("utf8") : input);
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  const temporary = join(dataDir, `.license-${randomUUID()}`);
  const target = join(dataDir, "license.json");
  const file = await open(temporary, "wx", 0o600);
  try {
    await file.writeFile(`${JSON.stringify(pair)}\n`);
    await file.sync();
    await file.close();
    await rename(temporary, target);
  } finally {
    await file.close().catch(() => undefined);
    await rm(temporary, { force: true });
  }
  return target;
}

const cleanServiceText = (value: string) => {
  if (!value || /[\u0000-\u001f\u007f]/u.test(value)) throw usageError("A service setting contains an empty value or control character.");
  return value;
};
const systemdQuote = (value: string) => `"${cleanServiceText(value).replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("%", "%%").replaceAll("$", () => "$$")}"`;
const xmlEscape = (value: string) => cleanServiceText(value).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
const psQuote = (value: string) => `'${cleanServiceText(value).replaceAll("'", "''")}'`;
/** Quote one Windows command-line argument according to CommandLineToArgvW rules. */
const winQuoteArg = (value: string) => {
  const clean = cleanServiceText(value);
  if (!/[\s"]/u.test(clean)) return clean;
  return `"${clean.replace(/(\\*)"/g, "$1$1\\\"").replace(/(\\+)$/, "$1$1")}"`;
};

/** Generate a systemd unit (Linux), launchd plist (macOS), or PowerShell service helper (Windows). */
export function renderServiceDefinition(options: {
  platform: HostPlatform;
  data: string;
  port: number;
  user?: string;
  envFile?: string;
  lanHttps?: boolean;
  executable?: string;
}): { filename: string; content: string; installHint: string } {
  const user = options.user ?? "open-workspace";
  if (options.platform !== "win32" && !/^[a-z_][a-z0-9_.-]*\$?$/iu.test(user)) {
    throw usageError("Supply a valid operating-system account name with --user.");
  }
  const executable = options.executable ?? (options.platform === "win32" ? "ows.cmd" : "/usr/local/bin/ows");
  const args = [executable, "start", "--service", "--data", options.data, "--port", String(options.port)];
  if (options.lanHttps) args.push("--lan-https");

  if (options.platform === "linux") {
    const lines = [
      "[Unit]",
      "Description=Open Workspace",
      "After=network-online.target",
      "Wants=network-online.target",
      "",
      "[Service]",
      "Type=simple",
      `User=${user}`,
      ...(options.envFile ? [`EnvironmentFile=${systemdQuote(options.envFile)}`] : []),
      ...(options.lanHttps ? ["Environment=WORKSPACE_SERVICE_LAN_HTTPS=true"] : []),
      `ExecStart=${args.map(systemdQuote).join(" ")}`,
      "Restart=on-failure",
      "UMask=0077",
      "",
      "[Install]",
      "WantedBy=multi-user.target",
      "",
    ];
    return {
      filename: "open-workspace.service",
      content: lines.join("\n"),
      installHint: "sudo cp open-workspace.service /etc/systemd/system/ && sudo systemctl daemon-reload && sudo systemctl enable --now open-workspace.service",
    };
  }

  if (options.platform === "darwin") {
    const label = "org.open-workspace.server";
    const lines = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
      "<plist version=\"1.0\"><dict>",
      `<key>Label</key><string>${label}</string>`,
      `<key>UserName</key><string>${xmlEscape(user)}</string>`,
      "<key>ProgramArguments</key><array>",
      ...args.map(arg => `  <string>${xmlEscape(arg)}</string>`),
      "</array>",
      ...(options.lanHttps ? ["<key>EnvironmentVariables</key><dict><key>WORKSPACE_SERVICE_LAN_HTTPS</key><string>true</string></dict>"] : []),
      "<key>RunAtLoad</key><true/>",
      "<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>",
      "</dict></plist>",
      "",
    ];
    return {
      filename: `${label}.plist`,
      content: lines.join("\n"),
      installHint: `sudo cp ${label}.plist /Library/LaunchDaemons/ && sudo launchctl bootstrap system /Library/LaunchDaemons/${label}.plist`,
    };
  }

  const binaryCommandLine = args.map(winQuoteArg).join(" ");
  const lines = [
    "# Open Workspace Windows service setup helper",
    "# Run from an elevated (Administrator) PowerShell prompt.",
    '$ErrorActionPreference = "Stop"',
    `$serviceName = 'OpenWorkspace'`,
    `$dataDir = ${psQuote(options.data)}`,
    `$binaryPath = ${psQuote(binaryCommandLine)}`,
    "if (-not (Test-Path -LiteralPath $dataDir)) { New-Item -ItemType Directory -Path $dataDir -Force | Out-Null }",
    "if (Get-Service -Name $serviceName -ErrorAction SilentlyContinue) {",
    '  Write-Host "Service $serviceName already exists. Stopping before updating..."',
    "  Stop-Service -Name $serviceName -Force",
    "  & sc.exe delete $serviceName | Out-Null",
    "}",
    `# For production MSI installs, prefer: ows service install --msi OpenWorkspace.msi`,
    `New-Service -Name $serviceName -DisplayName 'Open Workspace Server' -BinaryPathName $binaryPath -StartupType Automatic`,
    "Start-Service -Name $serviceName",
    "",
  ];
  return {
    filename: "install-open-workspace-service.ps1",
    content: lines.join("\r\n"),
    installHint: "powershell -ExecutionPolicy Bypass -File .\\install-open-workspace-service.ps1",
  };
}

export function resolveFirewallBackend(preferred: string | undefined, platform: string = process.platform): FirewallBackend {
  const chosen = (preferred ?? "auto").toLowerCase();
  if (chosen === "ufw" || chosen === "firewalld" || chosen === "windows" || chosen === "pf") return chosen;
  if (chosen !== "auto") throw usageError("Choose --backend auto, ufw, firewalld, windows or pf.");
  if (platform === "win32") return "windows";
  if (platform === "darwin") return "pf";
  return "ufw";
}

function parseSubnet(subnet: string): { cidr: string; family: 4 | 6 } {
  const parts = subnet.split("/");
  if (parts.length !== 2 || !/^\d{1,3}$/.test(parts[1]!)) {
    throw usageError("Supply a valid CIDR range with --subnet (for example 192.168.1.0/24 or fd00::/64).");
  }
  const family = isIP(parts[0]!);
  const prefix = Number(parts[1]);
  const max = family === 4 ? 32 : family === 6 ? 128 : -1;
  if ((family !== 4 && family !== 6) || !Number.isInteger(prefix) || prefix < 0 || prefix > max) {
    throw usageError("Supply a valid IPv4 (/0-/32) or IPv6 (/0-/128) CIDR range with --subnet.");
  }
  return { cidr: `${parts[0]}/${prefix}`, family };
}

/** Generate firewall rules and operator commands for HTTPS (TCP) and Meet media (UDP range). */
export function renderFirewallRules(options: {
  backend?: string;
  platform?: string;
  httpsPort?: number;
  mediaPorts?: { first: number; last: number };
  ip?: string;
  subnet?: string;
  iface?: string;
}): {
  backend: FirewallBackend;
  httpsPort: number;
  mediaPorts: { first: number; last: number };
  rules: string[];
  commands: string[];
} {
  const backend = resolveFirewallBackend(options.backend, options.platform);
  const httpsPort = options.httpsPort ?? 443;
  const mediaPorts = options.mediaPorts ?? { first: 44000, last: 44099 };
  if (!Number.isInteger(httpsPort) || httpsPort < 1 || httpsPort > 65535) throw usageError("HTTPS port must be between 1 and 65535.");
  const ipFamily = options.ip ? isIP(options.ip) : 0;
  if (options.ip && ipFamily === 0) throw usageError("Supply a valid IP address with --ip.");
  const parsedSubnet = options.subnet ? parseSubnet(options.subnet) : undefined;
  if (ipFamily && parsedSubnet && ipFamily !== parsedSubnet.family) {
    throw usageError("--ip and --subnet must use the same IP address family.");
  }
  const family: 4 | 6 = (ipFamily === 6 || parsedSubnet?.family === 6) ? 6 : 4;
  if (options.iface && !/^[a-zA-Z0-9][\w.:-]{0,14}$/.test(options.iface)) throw usageError("Supply a valid network interface name with --interface.");

  const udpDash = mediaPorts.first === mediaPorts.last ? String(mediaPorts.first) : `${mediaPorts.first}-${mediaPorts.last}`;
  const udpColon = mediaPorts.first === mediaPorts.last ? String(mediaPorts.first) : `${mediaPorts.first}:${mediaPorts.last}`;

  if (backend === "ufw") {
    const scope = [
      ...(options.iface ? [`in on ${options.iface}`] : []),
      ...(parsedSubnet ? [`from ${parsedSubnet.cidr}`] : []),
      ...(options.ip ? [`to ${options.ip}`] : ["to any"]),
    ].join(" ");
    const tcp = options.iface || parsedSubnet || options.ip
      ? `sudo ufw allow ${scope} port ${httpsPort} proto tcp comment "Open Workspace HTTPS"`
      : `sudo ufw allow ${httpsPort}/tcp comment "Open Workspace HTTPS"`;
    const udp = options.iface || parsedSubnet || options.ip
      ? `sudo ufw allow ${scope} port ${udpColon} proto udp comment "Open Workspace Meet Media"`
      : `sudo ufw allow ${udpColon}/udp comment "Open Workspace Meet Media"`;
    return { backend, httpsPort, mediaPorts, rules: [tcp, udp], commands: [tcp, udp, "sudo ufw status verbose"] };
  }

  if (backend === "firewalld") {
    if (parsedSubnet || options.ip) {
      const firewalldFamily = family === 6 ? "ipv6" : "ipv4";
      const src = parsedSubnet ? `source address="${parsedSubnet.cidr}" ` : "";
      const dst = options.ip ? `destination address="${options.ip}" ` : "";
      const tcpRich = `rule family="${firewalldFamily}" ${src}${dst}port port="${httpsPort}" protocol="tcp" accept`;
      const udpRich = `rule family="${firewalldFamily}" ${src}${dst}port port="${udpDash}" protocol="udp" accept`;
      const commands = [
        `sudo firewall-cmd --permanent --add-rich-rule='${tcpRich}'`,
        `sudo firewall-cmd --permanent --add-rich-rule='${udpRich}'`,
        "sudo firewall-cmd --reload",
      ];
      return { backend, httpsPort, mediaPorts, rules: [tcpRich, udpRich], commands };
    }
    const tcp = `sudo firewall-cmd --permanent --add-port=${httpsPort}/tcp`;
    const udp = `sudo firewall-cmd --permanent --add-port=${udpDash}/udp`;
    return { backend, httpsPort, mediaPorts, rules: [`${httpsPort}/tcp`, `${udpDash}/udp`], commands: [tcp, udp, "sudo firewall-cmd --reload"] };
  }

  if (backend === "windows") {
    const remote = parsedSubnet ? ` -RemoteAddress ${parsedSubnet.cidr}` : "";
    const local = options.ip ? ` -LocalAddress ${options.ip}` : "";
    const tcp = `New-NetFirewallRule -DisplayName "Open Workspace HTTPS" -Direction Inbound -Protocol TCP -LocalPort ${httpsPort}${local}${remote} -Profile Private,Domain -Action Allow`;
    const udp = `New-NetFirewallRule -DisplayName "Open Workspace Meet Media (UDP)" -Direction Inbound -Protocol UDP -LocalPort ${udpDash}${local}${remote} -Profile Private,Domain -Action Allow`;
    return { backend, httpsPort, mediaPorts, rules: [tcp, udp], commands: [tcp, udp] };
  }

  // macOS / BSD PF rules
  const onIface = options.iface ? `on ${options.iface} ` : "";
  const inet = family === 6 ? "inet6" : "inet";
  const from = parsedSubnet?.cidr ?? "any";
  const to = options.ip ?? "any";
  const tcpRule = `pass in ${onIface}${inet} proto tcp from ${from} to ${to} port ${httpsPort}`;
  const udpRule = `pass in ${onIface}${inet} proto udp from ${from} to ${to} port ${udpColon}`;
  const commands = [
    `printf '%s\\n' '${tcpRule}' '${udpRule}' | sudo pfctl -a open-workspace -f -`,
    "sudo pfctl -a open-workspace -sr",
  ];
  return { backend, httpsPort, mediaPorts, rules: [tcpRule, udpRule], commands };
}

export interface UpgradeCheckItem {
  name: string;
  status: "ok" | "warn" | "fail";
  message: string;
}

/** Run pre-upgrade safety checks against an installation's data directory. */
export async function checkUpgradeReadiness(dataDir: string, env: Record<string, string | undefined>): Promise<{
  ok: boolean;
  data: string;
  checks: UpgradeCheckItem[];
  nextSteps: string[];
}> {
  const checks: UpgradeCheckItem[] = [];
  let dataExists = false;
  try {
    const info = await stat(dataDir);
    if (info.isDirectory()) {
      dataExists = true;
      checks.push({ name: "data_directory", status: "ok", message: `Data directory exists at ${dataDir}.` });
    } else {
      checks.push({ name: "data_directory", status: "fail", message: `${dataDir} is not a directory.` });
    }
  } catch {
    checks.push({ name: "data_directory", status: "fail", message: `Data directory ${dataDir} does not exist. Run ows install or pass --data.` });
  }

  const dbEngine = (env.WORKSPACE_DATABASE ?? "sqlite").trim().toLowerCase();
  if (dbEngine === "postgres") {
    if (env.WORKSPACE_DATABASE_URL?.trim()) {
      checks.push({ name: "database", status: "ok", message: "PostgreSQL database URL is configured." });
    } else {
      checks.push({ name: "database", status: "fail", message: "WORKSPACE_DATABASE=postgres requires WORKSPACE_DATABASE_URL." });
    }
  } else if (dataExists) {
    const sqlitePath = join(dataDir, "workspace.sqlite");
    if (existsSync(sqlitePath)) {
      checks.push({ name: "database", status: "ok", message: "SQLite workspace database found." });
    } else {
      checks.push({ name: "database", status: "warn", message: "No workspace.sqlite yet (fresh installation)." });
    }
  }

  if (dataExists && existsSync(join(dataDir, "lan-https"))) {
    try {
      const ip = await readLanAddress(dataDir);
      const serverPem = await readFile(join(dataDir, "lan-https", "server.pem"), "utf8");
      const leaf = new X509Certificate(serverPem);
      if (!leaf.checkIP(ip)) {
        checks.push({ name: "tls", status: "fail", message: `LAN HTTPS server certificate does not match enrolled IP ${ip}.` });
      } else if (Date.parse(leaf.validTo) <= Date.now()) {
        checks.push({ name: "tls", status: "warn", message: `LAN HTTPS certificate for ${ip} expired on ${leaf.validTo}. Run ows https renew.` });
      } else {
        checks.push({ name: "tls", status: "ok", message: `LAN HTTPS certificate for ${ip} is valid until ${leaf.validTo}.` });
      }
    } catch (error) {
      checks.push({ name: "tls", status: "fail", message: error instanceof Error ? error.message : "LAN HTTPS files could not be verified." });
    }
  }

  if (dataExists && existsSync(join(dataDir, "license.json"))) {
    try {
      parseLicenseJson(await readFile(join(dataDir, "license.json"), "utf8"));
      checks.push({ name: "license", status: "ok", message: "Deployment license file is present and well-formed." });
    } catch {
      checks.push({ name: "license", status: "fail", message: "Deployment license file is invalid. Re-run ows license set." });
    }
  }

  const ok = checks.every(item => item.status !== "fail");
  const nextSteps = ok ? [
    `1. Take a verified backup first: ows backup --to backup-pre-upgrade`,
    "2. Upgrade the server package or container image and restart the service.",
    "3. Confirm readiness at GET /workspace-api/health/ready.",
  ] : [
    "Fix every failed pre-check above before upgrading.",
  ];
  return { ok, data: dataDir, checks, nextSteps };
}

function resolveHostPlatform(value: string | undefined): HostPlatform {
  const chosen = (value ?? process.platform).toLowerCase();
  if (chosen === "linux" || chosen === "darwin" || chosen === "win32") return chosen;
  if (chosen === "macos") return "darwin";
  if (chosen === "windows") return "win32";
  throw usageError("Choose --platform linux, darwin (macos) or win32 (windows).");
}

function formatTrustTarget(osName: string | undefined): EnrollmentFormat {
  const chosen = (osName ?? "").toLowerCase();
  if (chosen === "windows" || chosen === "win32" || chosen === "ps1") return "ps1";
  if (chosen === "linux" || chosen === "sh") return "sh";
  if (chosen === "macos" || chosen === "darwin" || chosen === "command") return "command";
  if (chosen === "ios" || chosen === "mobileconfig") return "mobileconfig";
  if (chosen === "android" || chosen === "cer") return "cer";
  throw usageError("Choose --os macos, windows, linux, ios or android.");
}

export async function hostCommand(
  command: "install" | "upgrade" | "license" | "firewall" | "https",
  args: string[],
  terminal: Terminal,
  env: Record<string, string | undefined>,
  asJson = false,
): Promise<number> {
  const json = flag(args, "--json") || asJson;

  if (command === "license") {
    if (wantsHelp(args)) {
      terminal.out(hostHelp.license);
      return exitCodes.ok;
    }
    const sub = args.shift();
    if (sub !== "set") throw usageError("Use: ows license set [--data DIR] [--file FILE]");
    const data = defaultDataDir(option(args, "--data"), env, terminal.cwd);
    const file = option(args, "--file");
    nothingElse(args);
    let raw: string | Uint8Array;
    if (file) {
      try { raw = await readFile(resolve(terminal.cwd ?? ".", file)); }
      catch { throw new CliError(`The license file ${file} cannot be read.`, exitCodes.failed); }
    } else if (terminal.stdin && !terminal.stdinIsTTY) {
      raw = await terminal.stdin();
    } else {
      throw usageError("Supply --file FILE (.zip or .json) or pipe the license JSON to standard input.");
    }
    const target = await saveDeploymentLicense(data, raw);
    if (json) terminal.out(JSON.stringify({ stored: true, path: target }, null, 2));
    else terminal.out("Deployment license stored securely. Restart the workspace server to apply it.");
    return exitCodes.ok;
  }

  if (command === "firewall") {
    if (wantsHelp(args)) {
      terminal.out(hostHelp.firewall);
      return exitCodes.ok;
    }
    const sub = args[0] && !args[0].startsWith("--") ? args.shift() : "rules";
    if (sub !== "rules" && sub !== "show") throw usageError("Use: ows firewall [rules|show] [--backend auto|ufw|firewalld|windows|pf] [--https-port 443] [--media-ports 44000-44099]");
    const backend = option(args, "--backend");
    const httpsPort = parsePort(option(args, "--https-port") ?? option(args, "--port"), 443, "HTTPS port");
    const mediaPorts = parsePortRange(option(args, "--media-ports"));
    const ip = option(args, "--ip");
    const subnet = option(args, "--subnet");
    const iface = option(args, "--interface");
    nothingElse(args);
    const result = renderFirewallRules({ backend, httpsPort, mediaPorts, ip, subnet, iface });
    if (json) {
      terminal.out(JSON.stringify(result, null, 2));
    } else {
      terminal.out(`Firewall rules (${result.backend}) for HTTPS TCP ${result.httpsPort} and Meet media UDP ${result.mediaPorts.first}-${result.mediaPorts.last}:`);
      for (const line of result.commands) terminal.out(`  ${line}`);
    }
    return exitCodes.ok;
  }

  if (command === "upgrade") {
    if (wantsHelp(args)) {
      terminal.out(hostHelp.upgrade);
      return exitCodes.ok;
    }
    const sub = args[0] && !args[0].startsWith("--") ? args.shift() : undefined;
    const checkOnly = flag(args, "--check") || sub === "check";
    const rollback = flag(args, "--rollback") || sub === "rollback";
    const dryRun = flag(args, "--dry-run");
    if (sub && sub !== "check" && sub !== "rollback" && sub !== "status") {
      throw usageError("Use: ows upgrade [--check | --rollback | status] [--data DIR] [--backup-dir DIR] [--key-file FILE] [--mail-dir DIR] [--dry-run] [--json]");
    }
    const data = defaultDataDir(option(args, "--data"), env, terminal.cwd);
    if (checkOnly) {
      if (rollback || dryRun || sub === "status") throw usageError("--check cannot be combined with --rollback, --dry-run or status.");
      nothingElse(args);
      const report = await checkUpgradeReadiness(data, env);
      if (json) {
        terminal.out(JSON.stringify({ ...report, checkOnly }, null, 2));
      } else {
        terminal.out(`Upgrade pre-check for ${report.data}: ${report.ok ? "ready" : "blocked"}`);
        for (const item of report.checks) terminal.out(`  [${item.status}] ${item.name}: ${item.message}`);
        for (const step of report.nextSteps) terminal.out(step);
      }
      return report.ok ? exitCodes.ok : exitCodes.precondition_failed;
    }
    const backupDir = option(args, "--backup-dir");
    const fromBackup = option(args, "--from");
    const keyFile = option(args, "--key-file");
    const secretKeyFile = option(args, "--secret-key-file");
    const mailDir = option(args, "--mail-dir");
    const journalPath = option(args, "--journal");
    const fromVersion = option(args, "--from-version");
    const toVersion = option(args, "--to-version");
    const applyCommand = option(args, "--apply-command");
    const healthUrl = option(args, "--health-url");
    nothingElse(args);
    if (sub === "status") {
      if (rollback || dryRun || applyCommand || fromBackup || healthUrl || fromVersion || toVersion || keyFile || secretKeyFile || mailDir || journalPath) {
        throw usageError("upgrade status accepts only --data, --backup-dir and --json.");
      }
    }
    if (rollback) {
      if (dryRun || applyCommand || fromVersion || toVersion) {
        throw usageError("--rollback cannot be combined with --dry-run, --apply-command, --from-version or --to-version.");
      }
    }
    if (fromBackup && !rollback) throw usageError("--from is only valid with --rollback.");
    const { executeUpgradeCommand } = await import("./upgrade.ts");
    return await executeUpgradeCommand({
      ...(sub ? { sub } : {}),
      rollback,
      dryRun,
      data,
      ...(backupDir ? { backupDir } : {}),
      ...(fromBackup ? { fromBackup } : {}),
      ...(keyFile ? { keyFile } : {}),
      ...(secretKeyFile ? { secretKeyFile } : {}),
      ...(mailDir ? { mailDir } : {}),
      ...(journalPath ? { journalPath } : {}),
      ...(fromVersion ? { fromVersion } : {}),
      ...(toVersion ? { toVersion } : {}),
      ...(applyCommand ? { applyCommand } : {}),
      ...(healthUrl ? { healthUrl } : {}),
      json,
      terminal,
      env,
    });
  }

  if (command === "https") {
    if (wantsHelp(args)) {
      const subHelp = args[0] && !args[0].startsWith("-") ? args[0] : undefined;
      terminal.out(subHelp && hostHelp[`https ${subHelp}`] ? hostHelp[`https ${subHelp}`] : hostHelp.https);
      return exitCodes.ok;
    }
    const sub = args.shift();
    if (sub === "init") {
      const ip = option(args, "--ip");
      const extraIps = multiOption(args, "--extra-ip");
      const hostnames = multiOption(args, "--hostname");
      const data = defaultDataDir(option(args, "--data"), env, terminal.cwd);
      nothingElse(args);
      if (!ip) throw usageError("Supply --ip with the workspace's private IPv4 address.");
      try {
        const result = await initializeLanHttps(data, ip, Date.now(), {
          ...(extraIps.length ? { extraIps } : {}),
          ...(hostnames.length ? { hostnames } : {}),
        });
        const commands = lanTrustCommands(ip, result.fingerprint);
        if (json) {
          terminal.out(JSON.stringify({ ip, directory: result.directory, rootCert: join(result.directory, "root.pem"), fingerprint: result.fingerprint, extraIps, hostnames, trustCommands: commands }, null, 2));
        } else {
          terminal.out(`Public certificate: ${join(result.directory, "root.pem")}`);
          terminal.out(`SHA-256: ${result.fingerprint}`);
          terminal.out(`macOS:   ${commands.macos}`);
          terminal.out(`Windows: ${commands.windows}`);
          terminal.out(`Linux:   ${commands.linux}`);
        }
        return exitCodes.ok;
      } catch (error) {
        throw new CliError(error instanceof Error ? error.message : String(error), exitCodes.invalid_input);
      }
    }
    if (sub === "renew") {
      const data = defaultDataDir(option(args, "--data"), env, terminal.cwd);
      nothingElse(args);
      await requireLanAddress(data);
      await renewLanHttps(data);
      if (json) terminal.out(JSON.stringify({ renewed: true, data }, null, 2));
      else terminal.out("Local HTTPS certificate renewed. A running LAN listener reloads it automatically.");
      return exitCodes.ok;
    }
    if (sub === "export") {
      const data = defaultDataDir(option(args, "--data"), env, terminal.cwd);
      const out = option(args, "--out");
      nothingElse(args);
      if (!out) throw usageError("Supply --out FILE (.cer, .crt, .mobileconfig, .ps1, .command or .sh).");
      const ip = await requireLanAddress(data);
      const target = resolve(terminal.cwd ?? ".", out);
      const fingerprint = await exportLanRoot(data, ip, target);
      if (json) terminal.out(JSON.stringify({ out: target, ip, fingerprint }, null, 2));
      else terminal.out(`Exported ${target}\nVerify SHA-256: ${fingerprint}`);
      return exitCodes.ok;
    }
    if (sub === "trust") {
      const data = defaultDataDir(option(args, "--data"), env, terminal.cwd);
      const osTarget = option(args, "--os");
      const out = option(args, "--out");
      nothingElse(args);
      const format = formatTrustTarget(osTarget);
      const ip = await requireLanAddress(data);
      const artifact = await lanTrustArtifact(data, ip, format);
      if (out) {
        const target = resolve(terminal.cwd ?? ".", out);
        const content = artifact.encoding === "base64" ? Buffer.from(artifact.content, "base64") : artifact.content;
        await writeFile(target, content, { flag: "wx", mode: 0o644 });
        if (json) terminal.out(JSON.stringify({ out: target, filename: artifact.filename, ip: artifact.ip, fingerprint: artifact.fingerprint }, null, 2));
        else terminal.out(`Trust helper written to ${target}\nVerify SHA-256: ${artifact.fingerprint}`);
      } else if (json) {
        terminal.out(JSON.stringify(artifact, null, 2));
      } else {
        terminal.out(artifact.encoding === "base64" ? artifact.content : artifact.content.trimEnd());
      }
      return exitCodes.ok;
    }
    if (sub === "enroll") {
      const data = defaultDataDir(option(args, "--data"), env, terminal.cwd);
      const out = option(args, "--out");
      const format = (option(args, "--format") ?? "cer") as EnrollmentFormat;
      const port = parsePort(option(args, "--port"), 0, "Enrollment port");
      nothingElse(args);
      if (!out || extname(out).toLowerCase() !== ".svg") throw usageError("Supply --out FILE.svg for the enrollment QR code.");
      const ip = await requireLanAddress(data);
      const transfer = await openLanEnrollment(data, ip, format, port);
      const target = resolve(terminal.cwd ?? ".", out);
      try {
        await writeFile(target, renderEnrollmentQrSvg(transfer.url), { flag: "wx", mode: 0o600 });
      } catch (error) {
        transfer.server.close();
        throw error;
      }
      const lifetime = 5 * 60_000;
      const expiresAt = new Date(Date.now() + lifetime).toISOString();
      const closeTransfer = () => { transfer.server.close(); };
      const timer = setTimeout(closeTransfer, lifetime);
      timer.unref();
      process.once("SIGINT", closeTransfer);
      process.once("SIGTERM", closeTransfer);
      transfer.server.once("close", () => {
        clearTimeout(timer);
        process.off("SIGINT", closeTransfer);
        process.off("SIGTERM", closeTransfer);
      });
      if (json) terminal.out(JSON.stringify({ out: target, url: transfer.url, fingerprint: transfer.fingerprint, expiresAt }, null, 2));
      else terminal.out(`QR code written to ${target}\nOne-time URL: ${transfer.url}\nVerify SHA-256: ${transfer.fingerprint}\nExpires at ${expiresAt}. Ctrl+C cancels the transfer.`);
      return exitCodes.ok;
    }
    throw usageError("Use: ows https init|renew|export|trust|enroll");
  }

  // `install`
  if (wantsHelp(args)) {
    terminal.out(hostHelp.install);
    return exitCodes.ok;
  }
  const data = defaultDataDir(option(args, "--data"), env, terminal.cwd);
  const port = parsePort(option(args, "--port"), 3010, "Port");
  const ip = option(args, "--ip");
  const domain = option(args, "--domain");
  const extraIps = multiOption(args, "--extra-ip");
  const hostnames = multiOption(args, "--hostname");
  const platform = resolveHostPlatform(option(args, "--platform"));
  const user = option(args, "--user");
  const envFile = option(args, "--env-file");
  const dryRun = flag(args, "--dry-run");
  const tls: TlsModeSelection = (() => {
    try { return selectTlsMode({ domain, ip }); }
    catch (error) { throw new CliError(error instanceof Error ? error.message : String(error), exitCodes.invalid_input); }
  })();
  const defaultHttpsPort = tls.mode === "acme" ? 443 : port;
  const httpsPort = parsePort(option(args, "--https-port"), defaultHttpsPort, "HTTPS port");
  const mediaPorts = parsePortRange(option(args, "--media-ports"));
  const backend = option(args, "--backend");
  nothingElse(args);

  const service = renderServiceDefinition({
    platform,
    data,
    port,
    user,
    envFile,
    lanHttps: tls.mode === "local-ca",
  });
  const firewall = renderFirewallRules({
    backend,
    platform,
    httpsPort,
    mediaPorts,
    ...(tls.mode === "local-ca" ? { ip: tls.ip } : {}),
  });

  let fingerprint: string | undefined;
  let trustCommands: ReturnType<typeof lanTrustCommands> | undefined;
  let servicePath: string | undefined;

  if (!dryRun) {
    await mkdir(join(data, "service"), { recursive: true, mode: 0o700 });
    servicePath = join(data, "service", service.filename);
    await writeFile(servicePath, service.content, { mode: 0o644 });
    await writeFile(join(data, "service", "firewall-rules.txt"), `${firewall.commands.join("\n")}\n`, { mode: 0o644 });
    if (tls.mode === "local-ca") {
      const initialized = await initializeLanHttps(data, tls.ip, Date.now(), {
        ...(extraIps.length ? { extraIps } : {}),
        ...(hostnames.length ? { hostnames } : {}),
      });
      fingerprint = initialized.fingerprint;
      trustCommands = lanTrustCommands(tls.ip, fingerprint);
    }
  }

  const plan = {
    dryRun,
    platform,
    data,
    port,
    tls,
    ...(fingerprint ? { fingerprint } : {}),
    ...(trustCommands ? { trustCommands } : {}),
    service: { ...service, ...(servicePath ? { path: servicePath } : {}) },
    firewall,
    origin: tls.mode === "acme"
      ? `https://${tls.domain}${httpsPort === 443 ? "" : `:${httpsPort}`}`
      : tls.mode === "local-ca"
        ? `https://${tls.ip}:${httpsPort}`
        : `http://127.0.0.1:${port}`,
  };

  if (json) {
    terminal.out(JSON.stringify(plan, null, 2));
  } else {
    terminal.out(`Open Workspace installation plan${dryRun ? " (dry run)" : ""}`);
    terminal.out(`  Platform:  ${platform}`);
    terminal.out(`  Data dir:  ${data}`);
    terminal.out(`  TLS mode:  ${tls.mode} (${plan.origin})`);
    if (fingerprint) terminal.out(`  CA SHA-256: ${fingerprint}`);
    terminal.out(`  Service:   ${servicePath ?? service.filename}`);
    terminal.out(`  Install:   ${service.installHint}`);
    terminal.out(`  Firewall (${firewall.backend}):`);
    for (const cmd of firewall.commands) terminal.out(`    ${cmd}`);
    if (trustCommands) {
      terminal.out("  Device trust:");
      terminal.out(`    macOS:   ${trustCommands.macos}`);
      terminal.out(`    Windows: ${trustCommands.windows}`);
      terminal.out(`    Linux:   ${trustCommands.linux}`);
    }
  }
  return exitCodes.ok;
}
