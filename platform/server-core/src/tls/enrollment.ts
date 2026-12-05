import { randomUUID, X509Certificate } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { extname, join } from "node:path";
import { once } from "node:events";
import { createServer } from "node:http";
import { renderSVG } from "uqr";
import { isPrivateIpv4 } from "./lan.ts";

export type EnrollmentFormat = "cer" | "crt" | "mobileconfig" | "ps1" | "sh" | "command";

const SHA256_FINGERPRINT = /^[0-9A-Fa-f]{2}(?::[0-9A-Fa-f]{2}){31}$/;

function assertPrivateIpv4(ip: string) {
  if (!isPrivateIpv4(ip)) throw new Error("Supply a single private IPv4 address from 10/8, 172.16/12 or 192.168/16.");
}

function xmlEscape(value: string) {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&apos;");
}

function shortFingerprint(fingerprint: string) {
  return fingerprint.replaceAll(":", "").toLowerCase().slice(0, 12);
}

/** One-click Windows PowerShell script that verifies the SHA-256 fingerprint before trusting the public root. */
function windowsTrustScript(ip: string, root: X509Certificate): string {
  const fingerprint = root.fingerprint256;
  const thumbprint = root.fingerprint.replaceAll(":", "").toUpperCase();
  const b64 = root.raw.toString("base64");
  return [
    "# Open Workspace local HTTPS root trust helper for Windows",
    `# Enrolled LAN IP: ${ip}`,
    `# Expected SHA-256: ${fingerprint}`,
    "# Run in an elevated PowerShell window. Pass -Uninstall to remove trust.",
    "param([switch]$Uninstall)",
    '$ErrorActionPreference = "Stop"',
    "$principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())",
    'if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {',
    '  Write-Error "Run this script from an elevated (Administrator) PowerShell window."',
    "  exit 1",
    "}",
    `$expectedSha256 = "${fingerprint.replaceAll(":", "").toUpperCase()}"`,
    `$thumbprint = "${thumbprint}"`,
    "if ($Uninstall) {",
    "  & certutil.exe -delstore Root $thumbprint",
    '  Write-Host "Removed Open Workspace local HTTPS root from Local Machine Root store."',
    "  exit 0",
    "}",
    `$certBytes = [Convert]::FromBase64String("${b64}")`,
    "$actualSha256 = ([System.BitConverter]::ToString([System.Security.Cryptography.SHA256]::Create().ComputeHash($certBytes))).Replace('-', '')",
    "if ($actualSha256 -ne $expectedSha256) {",
    '  Write-Error "Certificate SHA-256 mismatch. Aborting without modifying trust."',
    "  exit 1",
    "}",
    `$tempFile = Join-Path $env:TEMP "open-workspace-root-${shortFingerprint(fingerprint)}.cer"`,
    "try {",
    "  [System.IO.File]::WriteAllBytes($tempFile, $certBytes)",
    "  & certutil.exe -addstore -f Root $tempFile",
    `  Write-Host "Trusted Open Workspace local HTTPS root for ${ip} (SHA-256 ${fingerprint})."`,
    "} finally {",
    "  if (Test-Path $tempFile) { Remove-Item -Force $tempFile }",
    "}",
    "",
  ].join("\r\n");
}

/** One-click macOS Keychain script that verifies the SHA-256 fingerprint before trusting the public root. */
function macosTrustScript(ip: string, root: X509Certificate): string {
  const fingerprint = root.fingerprint256;
  const sha1 = root.fingerprint.replaceAll(":", "").toUpperCase();
  const pem = root.toString().trimEnd();
  return [
    "#!/usr/bin/env bash",
    "set -euo pipefail",
    "# Open Workspace local HTTPS root trust helper for macOS",
    `# Enrolled LAN IP: ${ip}`,
    `# Expected SHA-256: ${fingerprint}`,
    "# Run with --remove to withdraw trust from the System Keychain.",
    `EXPECTED_SHA256="${fingerprint}"`,
    `CERT_SHA1="${sha1}"`,
    'if [ "${1:-}" = "--remove" ]; then',
    '  sudo security delete-certificate -Z "$CERT_SHA1" /Library/Keychains/System.keychain',
    '  echo "Removed Open Workspace local HTTPS root from System Keychain."',
    "  exit 0",
    "fi",
    'TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/open-workspace-root.XXXXXX")"',
    'TMP_CERT="$TMP_DIR/root.pem"',
    'trap \'rm -rf "$TMP_DIR"\' EXIT',
    "cat <<'EOF' > \"$TMP_CERT\"",
    pem,
    "EOF",
    'ACTUAL_SHA256="$(openssl x509 -in "$TMP_CERT" -noout -fingerprint -sha256 | sed \'s/^.*=//\')"',
    'if [ "$ACTUAL_SHA256" != "$EXPECTED_SHA256" ]; then',
    '  echo "Certificate SHA-256 mismatch. Aborting without modifying trust." >&2',
    "  exit 1",
    "fi",
    'sudo security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain "$TMP_CERT"',
    `echo "Trusted Open Workspace local HTTPS root for ${ip} (SHA-256 ${fingerprint})."`,
    "",
  ].join("\n");
}

/** One-click Linux trust script supporting update-ca-certificates (Debian/Ubuntu) and update-ca-trust (Fedora/RHEL/Arch). */
function linuxTrustScript(ip: string, root: X509Certificate): string {
  const fingerprint = root.fingerprint256;
  const slug = `open-workspace-${shortFingerprint(fingerprint)}.crt`;
  const pem = root.toString().trimEnd();
  return [
    "#!/usr/bin/env sh",
    "set -eu",
    "# Open Workspace local HTTPS root trust helper for Linux",
    `# Enrolled LAN IP: ${ip}`,
    `# Expected SHA-256: ${fingerprint}`,
    "# Run with --remove to withdraw trust from the system CA store.",
    `EXPECTED_SHA256="${fingerprint}"`,
    `CERT_NAME="${slug}"`,
    'if command -v update-ca-certificates >/dev/null 2>&1; then',
    '  TARGET="/usr/local/share/ca-certificates/$CERT_NAME"',
    '  UPDATE_CMD="update-ca-certificates"',
    'elif command -v update-ca-trust >/dev/null 2>&1; then',
    '  TARGET="/etc/pki/ca-trust/source/anchors/$CERT_NAME"',
    '  UPDATE_CMD="update-ca-trust extract"',
    "else",
    '  echo "Neither update-ca-certificates nor update-ca-trust was found." >&2',
    "  exit 1",
    "fi",
    'if [ "${1:-}" = "--remove" ]; then',
    '  sudo rm -f "$TARGET"',
    '  sudo $UPDATE_CMD',
    '  echo "Removed Open Workspace local HTTPS root from system trust store."',
    "  exit 0",
    "fi",
    'TMP_CERT="$(mktemp)"',
    'trap \'rm -f "$TMP_CERT"\' EXIT',
    "cat <<'EOF' > \"$TMP_CERT\"",
    pem,
    "EOF",
    'if command -v openssl >/dev/null 2>&1; then',
    '  ACTUAL_SHA256="$(openssl x509 -in "$TMP_CERT" -noout -fingerprint -sha256 | sed \'s/^.*=//\')"',
    '  if [ "$ACTUAL_SHA256" != "$EXPECTED_SHA256" ]; then',
    '    echo "Certificate SHA-256 mismatch. Aborting without modifying trust." >&2',
    "    exit 1",
    "  fi",
    "fi",
    'sudo install -m 0644 "$TMP_CERT" "$TARGET"',
    'sudo $UPDATE_CMD',
    `echo "Trusted Open Workspace local HTTPS root for ${ip} (SHA-256 ${fingerprint})."`,
    "",
  ].join("\n");
}

/** Concise per-OS trust commands for CLI output and documentation. */
export function lanTrustCommands(ip: string, fingerprint: string) {
  assertPrivateIpv4(ip);
  if (!SHA256_FINGERPRINT.test(fingerprint)) throw new Error("Supply a valid colon-separated SHA-256 fingerprint.");
  const slug = `open-workspace-${shortFingerprint(fingerprint)}`;
  return {
    ip,
    fingerprint,
    macos: `open-workspace https export --out ${slug}.mobileconfig && open ${slug}.mobileconfig`,
    macosKeychain: `open-workspace https export --out ${slug}.command && bash ${slug}.command`,
    windows: `open-workspace https export --out ${slug}.ps1 && powershell -ExecutionPolicy Bypass -File .\\${slug}.ps1`,
    linux: `open-workspace https export --out ${slug}.sh && sh ./${slug}.sh`,
  };
}

/** Render an enrollment URL into a scannable SVG QR code. */
export function renderEnrollmentQrSvg(url: string): string {
  return renderSVG(url, { border: 4 });
}

/** Export the installation's public anchor or OS trust script for review in the device's native enrollment UI. */
export async function publicLanEnrollment(data: string, ip: string, suffix: string) {
  assertPrivateIpv4(ip);
  const root = new X509Certificate(await readFile(join(data, "lan-https", "root.pem")));
  const issuer = new X509Certificate(await readFile(join(data, "lan-https", "issuer.pem")));
  if (!root.ca || root.subject !== "O=Open Workspace local HTTPS\nCN=OWS local HTTPS " + ip ||
      !root.verify(root.publicKey) || !issuer.checkIssued(root) || !issuer.verify(root.publicKey)) {
    throw new Error("The public root and issuer do not match the enrolled LAN address.");
  }
  const fingerprint = root.fingerprint256;
  let bytes: Buffer | string;
  if (suffix === ".cer") bytes = root.raw;
  else if (suffix === ".crt") bytes = root.toString();
  else if (suffix === ".mobileconfig") {
    const id = xmlEscape("org.open-workspace.lan." + fingerprint.replaceAll(":", "").toLowerCase());
    const title = xmlEscape("Open Workspace at " + ip);
    const description = xmlEscape(`Compare this public certificate with the installation. SHA-256 ${fingerprint}`);
    bytes = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>PayloadType</key><string>Configuration</string>
<key>PayloadScope</key><string>System</string>
<key>PayloadVersion</key><integer>1</integer>
<key>PayloadIdentifier</key><string>${id}</string>
<key>PayloadUUID</key><string>${randomUUID()}</string>
<key>PayloadDisplayName</key><string>${title}</string>
<key>PayloadDescription</key><string>${description}</string>
<key>PayloadContent</key><array><dict>
<key>PayloadType</key><string>com.apple.security.root</string>
<key>PayloadVersion</key><integer>1</integer>
<key>PayloadIdentifier</key><string>${id}.root</string>
<key>PayloadUUID</key><string>${randomUUID()}</string>
<key>PayloadDisplayName</key><string>${title}</string>
<key>PayloadContent</key><data>${root.raw.toString("base64")}</data>
</dict></array></dict></plist>
`;
  } else if (suffix === ".ps1") bytes = windowsTrustScript(ip, root);
  else if (suffix === ".command") bytes = macosTrustScript(ip, root);
  else if (suffix === ".sh") bytes = linuxTrustScript(ip, root);
  else throw new Error("Choose a .cer, .crt, .mobileconfig, .ps1, .command or .sh enrollment file.");
  return { fingerprint, bytes };
}

export async function exportLanRoot(data: string, ip: string, out: string) {
  const { fingerprint, bytes } = await publicLanEnrollment(data, ip, extname(out).toLowerCase());
  // Exclusive creation also prevents an export from overwriting the installation's own files.
  await writeFile(out, bytes, { flag: "wx", mode: 0o644 });
  return fingerprint;
}

const types: Record<EnrollmentFormat, string> = {
  cer: "application/pkix-cert",
  crt: "application/x-x509-ca-cert",
  mobileconfig: "application/x-apple-aspen-config",
  ps1: "text/plain; charset=utf-8",
  sh: "text/x-shellscript; charset=utf-8",
  command: "text/x-shellscript; charset=utf-8",
};

const filenames: Record<EnrollmentFormat, string> = {
  cer: "open-workspace.cer",
  crt: "open-workspace.crt",
  mobileconfig: "open-workspace.mobileconfig",
  ps1: "open-workspace-trust.ps1",
  sh: "open-workspace-trust.sh",
  command: "open-workspace-trust.command",
};

/** Return a single trust artifact ready for authenticated browser download or CLI output. */
export async function lanTrustArtifact(data: string, ip: string, format: EnrollmentFormat) {
  if (!Object.hasOwn(types, format)) throw new Error("Choose a cer, crt, mobileconfig, ps1, sh or command trust format.");
  const { bytes, fingerprint } = await publicLanEnrollment(data, ip, "." + format);
  const binary = Buffer.isBuffer(bytes);
  return {
    ip,
    format,
    filename: filenames[format],
    contentType: types[format],
    encoding: binary ? "base64" as const : "utf8" as const,
    content: binary ? bytes.toString("base64") : bytes,
    fingerprint,
  };
}

export function isEnrollmentHost(host: string | undefined, ip: string, port: number) {
  return host === ip + ":" + port || (port === 80 && host === ip);
}

export async function openLanEnrollment(data: string, ip: string, format: EnrollmentFormat = "cer", port = 0) {
  if (!Object.hasOwn(types, format)) throw new Error("Choose the cer, crt, mobileconfig, ps1, sh or command enrollment format.");
  const { bytes, fingerprint } = await publicLanEnrollment(data, ip, "." + format);
  const file = filenames[format], path = "/" + randomUUID() + "/" + file;
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("Choose a valid enrollment port.");
  let claimed = false, bound = 0;
  const server = createServer((request, response) => {
    response.setHeader("connection", "close");
    if (claimed || request.url !== path || !isEnrollmentHost(request.headers.host, ip, bound) ||
        (request.method !== "GET" && request.method !== "HEAD")) {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, {
      "content-type": types[format], "content-length": Buffer.byteLength(bytes), "content-disposition": 'attachment; filename="' + file + '"',
      "cache-control": "no-store", "x-content-type-options": "nosniff",
    });
    if (request.method === "HEAD") { response.end(); return; }
    claimed = true;
    response.once("finish", () => server.close());
    response.once("close", () => { if (!response.writableFinished) claimed = false; });
    response.end(bytes);
  });
  server.listen(port, ip);
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") { server.close(); throw new Error("The enrollment listener needs a TCP port."); }
  bound = address.port;
  const url = new URL(path, "http://" + ip + ":" + bound).href;
  return { url, fingerprint, server };
}
