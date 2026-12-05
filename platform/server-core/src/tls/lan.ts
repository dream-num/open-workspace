import { createPrivateKey, generateKeyPairSync, randomUUID, X509Certificate, type KeyObject } from "node:crypto";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { isIP } from "node:net";
import { join } from "node:path";
import { certificate, newSerial } from "./certificate.ts";

const day = 86_400_000;
const organization = "Open Workspace local HTTPS";
const who = (common: string) => ({ common, organization });
const keys = () => generateKeyPairSync("ec", { namedCurve: "P-256" });
const pem = (key: KeyObject) => key.export({ type: "pkcs8", format: "pem" }).toString();

export interface LanHttpsOptions {
  /** Additional local IP addresses (private IPv4, loopback 127.0.0.1/::1, or IPv6 ULA fc00::/7) to include in SAN and NameConstraints. */
  extraIps?: string[];
  /** Optional local DNS hostnames (such as workspace.local) to include in SAN and NameConstraints. */
  hostnames?: string[];
}

export type TlsModeSelection =
  | { mode: "acme"; domain: string }
  | { mode: "local-ca"; ip: string }
  | { mode: "http" };

export function isPrivateIpv4(ip: string): boolean {
  if (isIP(ip) !== 4) return false;
  const [first, second] = ip.split(".").map(Number);
  return first === 10 || (first === 192 && second === 168) || (first === 172 && second >= 16 && second <= 31);
}

function isLocalExtraIp(ip: string): boolean {
  if (isPrivateIpv4(ip) || ip === "127.0.0.1" || ip === "::1") return true;
  if (ip.includes(".") || isIP(ip) !== 6) return false;
  const halves = ip.split("::");
  if (halves.length > 2) return false;
  const parts = (text: string) => text ? text.split(":") : [];
  const before = parts(halves[0]!);
  const after = halves.length === 2 ? parts(halves[1]!) : [];
  const missing = halves.length === 2 ? 8 - before.length - after.length : 0;
  if (missing < 0) return false;
  const groups = halves.length === 2 ? [...before, ...Array(missing).fill("0"), ...after] : before;
  if (groups.length !== 8 || groups.some(group => !/^[0-9a-fA-F]{1,4}$/.test(group))) return false;
  const value = parseInt(groups[0]!, 16);
  // RFC 4193 Unique Local IPv6 Unicast Addresses (fc00::/7).
  return (value & 0xfe00) === 0xfc00;
}

const LOCAL_HOSTNAME_SUFFIXES = [".local", ".internal", ".lan", ".home.arpa", ".localdomain"] as const;

function validateHostname(host: string): string {
  const normalized = host.trim().toLowerCase();
  const labels = normalized.split(".");
  if (!normalized || isIP(normalized) || normalized.length > 253 || labels.length < 2 ||
      labels.some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) ||
      !LOCAL_HOSTNAME_SUFFIXES.some(suffix => normalized.endsWith(suffix) && normalized.length > suffix.length)) {
    throw new Error("Supply a multi-label local DNS hostname ending in .local, .internal, .lan, .home.arpa or .localdomain.");
  }
  return normalized;
}

function localAddress(ip: string) {
  if (!isPrivateIpv4(ip)) {
    throw new Error("Supply a single private IPv4 address from 10/8, 172.16/12 or 192.168/16.");
  }
}

/** Decide whether an installation uses public ACME TLS, private-IP local CA TLS, or loopback HTTP. */
export function selectTlsMode(input: { domain?: string; ip?: string }): TlsModeSelection {
  const domain = input.domain?.trim().toLowerCase();
  const ip = input.ip?.trim();
  if (domain) {
    const labels = domain.split(".");
    if (isIP(domain) || domain.length > 253 || labels.length < 2 ||
        labels.some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) ||
        !/^[a-z][a-z0-9-]+$/.test(labels.at(-1)!)) {
      throw new Error("Enter one fully qualified public DNS name.");
    }
    return { mode: "acme", domain };
  }
  if (ip) {
    localAddress(ip);
    return { mode: "local-ca", ip };
  }
  return { mode: "http" };
}

export async function readLanAddress(data: string) {
  const ip = await readFile(join(data, "lan-https", "ip"), "utf8");
  localAddress(ip);
  return ip;
}

export async function readLanInfo(data: string): Promise<{ ip: string; fingerprint: string } | undefined> {
  try {
    const ip = await readLanAddress(data);
    const root = new X509Certificate(await readFile(join(data, "lan-https", "root.pem")));
    return { ip, fingerprint: root.fingerprint256 };
  } catch {
    return undefined;
  }
}

function normalizeOptions(ip: string, options?: LanHttpsOptions): { extraIps: string[]; hostnames: string[] } {
  const extraIps: string[] = [];
  for (const candidate of options?.extraIps ?? []) {
    const trimmed = candidate.trim();
    if (!trimmed || trimmed === ip) continue;
    if (!isLocalExtraIp(trimmed)) throw new Error("Extra LAN SAN addresses must be private IPv4, loopback, or private IPv6 ULA (fc00::/7).");
    if (!extraIps.includes(trimmed)) extraIps.push(trimmed);
  }
  const hostnames: string[] = [];
  for (const candidate of options?.hostnames ?? []) {
    const host = validateHostname(candidate);
    if (!hostnames.includes(host)) hostnames.push(host);
  }
  return { extraIps, hostnames };
}

async function readLanSan(dir: string, ip: string): Promise<{ extraIps: string[]; hostnames: string[] }> {
  let text: string;
  try { text = await readFile(join(dir, "san.json"), "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { extraIps: [], hostnames: [] };
    throw error;
  }
  const parsed = JSON.parse(text) as { extraIps?: unknown; hostnames?: unknown };
  if (!parsed || typeof parsed !== "object" ||
      (parsed.extraIps !== undefined && (!Array.isArray(parsed.extraIps) || parsed.extraIps.some(v => typeof v !== "string"))) ||
      (parsed.hostnames !== undefined && (!Array.isArray(parsed.hostnames) || parsed.hostnames.some(v => typeof v !== "string")))) {
    throw new Error("Invalid LAN SAN configuration in san.json.");
  }
  return normalizeOptions(ip, {
    extraIps: parsed.extraIps as string[] | undefined,
    hostnames: parsed.hostnames as string[] | undefined,
  });
}

function serverPem(ip: string, issuer: string, signer: KeyObject, now: number, extra: { extraIps: string[]; hostnames: string[] } = { extraIps: [], hostnames: [] }) {
  const ca = new X509Certificate(issuer);
  if (ca.subject !== `O=${organization}\nCN=OWS issuer ${ip}`) throw new Error("The local HTTPS issuer does not match the enrolled address.");
  if (!ca.checkPrivateKey(signer)) throw new Error("The local HTTPS issuer and key do not match.");
  const end = Math.min(now + 90 * day, Date.parse(ca.validTo));
  if (end <= now || now < Date.parse(ca.validFrom)) throw new Error("The local HTTPS issuer is outside its validity period.");
  const leaf = keys();
  const names = [ip, ...extra.extraIps, ...extra.hostnames];
  const signed = certificate({
    serial: newSerial(), subject: who("Open Workspace LAN server"), issuer: who(`OWS issuer ${ip}`), publicKey: leaf.publicKey, issuerPublicKey: ca.publicKey, signer,
    authority: false, names, serverOnly: true, notBefore: new Date(now - 60_000), notAfter: new Date(end),
  });
  return signed + issuer + pem(leaf.privateKey);
}

/** Only the public anchor leaves the installation. Its signing key is discarded once the restricted issuer exists. */
export async function initializeLanHttps(data: string, ip: string, now = Date.now(), options?: LanHttpsOptions) {
  localAddress(ip);
  const extra = normalizeOptions(ip, options);
  const directory = join(data, "lan-https");
  const root = keys(), issuer = keys();
  const start = new Date(now - 60_000), end = new Date(now + 3650 * day);
  const rootName = who(`OWS local HTTPS ${ip}`);
  const constraints = {
    permittedIp: ip,
    ...(extra.extraIps.length ? { permittedIps: extra.extraIps } : {}),
    ...(extra.hostnames.length ? { permittedDns: extra.hostnames } : {}),
  };
  const anchor = certificate({
    serial: newSerial(), subject: rootName, issuer: rootName, publicKey: root.publicKey, issuerPublicKey: root.publicKey, signer: root.privateKey,
    authority: true, pathLength: 1, ...constraints, notBefore: start, notAfter: end,
  });
  const ca = certificate({
    serial: newSerial(), subject: who(`OWS issuer ${ip}`), issuer: rootName, publicKey: issuer.publicKey, issuerPublicKey: root.publicKey, signer: root.privateKey,
    authority: true, pathLength: 0, ...constraints, notBefore: start, notAfter: end,
  });
  await mkdir(data, { recursive: true, mode: 0o700 });
  const stage = await mkdtemp(join(data, ".lan-https-"));
  try {
    const files: Record<string, string> = {
      "root.pem": anchor, "issuer.pem": ca, "issuer-key.pem": pem(issuer.privateKey), "ip": ip,
      "server.pem": serverPem(ip, ca, issuer.privateKey, now, extra),
      ...(extra.extraIps.length || extra.hostnames.length ? { "san.json": JSON.stringify(extra) + "\n" } : {}),
    };
    for (const [name, value] of Object.entries(files)) await writeFile(join(stage, name), value, { mode: 0o600 });
    // Publishing the entire directory also makes concurrent first starts leave one installation identity.
    try { await rename(stage, directory); } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOTEMPTY" && code !== "EEXIST" && !(process.platform === "win32" && code === "EPERM")) throw error;
      if (await readFile(join(directory, "ip"), "utf8") !== ip) throw new Error("This installation already has a different HTTPS address.");
    }
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
  return { directory, fingerprint: new X509Certificate(await readFile(join(directory, "root.pem"))).fingerprint256 };
}

/** Publish a fresh leaf and key together. Readers either open the old bundle or the complete replacement. */
export async function renewLanHttps(data: string, now = Date.now(), expectedIssuer?: string) {
  const dir = join(data, "lan-https");
  const ip = await readLanAddress(data);
  const issuer = await readFile(join(dir, "issuer.pem"), "utf8");
  const ca = new X509Certificate(issuer);
  const root = new X509Certificate(await readFile(join(dir, "root.pem")));
  if (!ca.checkIssued(root) || !ca.verify(root.publicKey) || (expectedIssuer && ca.fingerprint256 !== expectedIssuer)) {
    throw new Error("The local HTTPS issuer does not match the enrolled authority.");
  }
  const signer = createPrivateKey(await readFile(join(dir, "issuer-key.pem")));
  const extra = await readLanSan(dir, ip);
  const updated = serverPem(ip, issuer, signer, now, extra);
  const next = join(dir, `.server-${randomUUID()}`);
  try {
    await writeFile(next, updated, { flag: "wx", mode: 0o600 });
    await rename(next, join(dir, "server.pem"));
  } finally {
    await rm(next, { force: true });
  }
}
