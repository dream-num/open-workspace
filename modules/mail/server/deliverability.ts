import * as dns from "node:dns/promises";
import { isIP, isIPv4, isIPv6 } from "node:net";
import { WorkspaceError } from "@open-workspace/core/errors";
import type {
  DeliverabilityCheck,
  DeliverabilityDnsRecord,
  DeliverabilityReport,
  DeliverabilityStatus,
} from "@open-workspace/mail-contracts";

/*
 * BP42 Mail deliverability engine (DLV-001, DLV-002):
 * Pure, injectable DNS resolver abstraction + RFC-compliant validators for MX, SPF (RFC 7208),
 * DKIM (RFC 6376), DMARC (RFC 7489), PTR / FCrDNS, MTA-STS (RFC 8461), TLS-RPT (RFC 8460),
 * and optional BIMI, plus copy-paste DNS record blueprints and spam/refusal risk scoring.
 */

export interface MxRecord {
  exchange: string;
  priority: number;
}

export interface DnsResolver {
  resolveMx(hostname: string): Promise<MxRecord[]>;
  resolveTxt(hostname: string): Promise<string[][]>;
  resolve4(hostname: string): Promise<string[]>;
  resolve6(hostname: string): Promise<string[]>;
  reverse(ip: string): Promise<string[]>;
  fetchMtaStsPolicy?(domain: string): Promise<string | undefined>;
}

export interface FakeDnsFixture {
  mx?: Record<string, MxRecord[]>;
  txt?: Record<string, (string | string[])[]>;
  a?: Record<string, string[]>;
  aaaa?: Record<string, string[]>;
  ptr?: Record<string, string[]>;
  mtaStsPolicies?: Record<string, string>;
}

export interface ExpectedDkimKey {
  selector: string;
  keyType?: "rsa" | "ed25519";
  publicKey?: string;
  recordValue?: string;
}

export interface DeliverabilityInput {
  domain: string;
  mailHost?: string;
  outboundIp?: string;
  dkimSelector?: string;
  dkimKeys?: ExpectedDkimKey[];
  domainVerified?: boolean;
  onMailServer?: boolean;
  allowPrivateIps?: boolean;
  checkMtaStsPolicy?: boolean;
  now?: number;
}

const DOMAIN_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const SELECTOR_LABEL = /^[a-z0-9](?:[a-z0-9._-]{0,61}[a-z0-9])?$/i;
const INTERNAL_SUFFIXES = [".local", ".internal", ".localhost", ".arpa", ".home.arpa"] as const;
const DNS_TIMEOUT_MS = 5000;
export const SPF_MAX_LOOKUPS = 10;

let testResolver: DnsResolver | undefined;

/** Gets the injected test DNS resolver when running under `mailFixture`, or undefined in production. */
export function getTestDeliverabilityResolver(): DnsResolver | undefined {
  return testResolver;
}

/** Sets or clears the test DNS resolver override (used exclusively by tests and `mailFixture`). */
export function setTestDeliverabilityResolver(resolver: DnsResolver | undefined): void {
  testResolver = resolver;
}

/** Returns true when a normalized hostname uses a reserved/internal TLD or suffix. */
export function isInternalHostname(hostname: string): boolean {
  const norm = hostname.trim().toLowerCase().replace(/\.$/, "");
  if (norm === "localhost") return true;
  return INTERNAL_SUFFIXES.some((suffix) => norm.endsWith(suffix));
}

/** Strict RFC 1035 / 1123 domain validation that rejects malformed labels, IP literals, and injection characters. */
export function normalizeDomain(raw: string): string {
  if (typeof raw !== "string") throw new WorkspaceError("invalid_input", "Enter a valid domain name.");
  const trimmed = raw.trim().toLowerCase().replace(/\.$/, "");
  if (!trimmed || trimmed.length > 253) {
    throw new WorkspaceError("invalid_input", "Enter a valid domain name (1 to 253 characters).");
  }
  if (/[\s/\\:@?#,;*'"<>|()[\]{}\x00-\x1f\x7f]/.test(trimmed)) {
    throw new WorkspaceError("invalid_input", `Invalid domain name "${raw}": contains disallowed characters.`);
  }
  if (isIP(trimmed) !== 0) {
    throw new WorkspaceError("invalid_input", `Invalid domain name "${raw}": IP addresses are not mail domains.`);
  }
  const labels = trimmed.split(".");
  if (labels.length < 2) {
    throw new WorkspaceError("invalid_input", `Invalid domain name "${raw}": must include at least one dot (e.g. example.com).`);
  }
  for (const label of labels) {
    if (!DOMAIN_LABEL.test(label)) {
      throw new WorkspaceError("invalid_input", `Invalid domain name "${raw}": malformed label "${label}".`);
    }
  }
  if (/^\d+$/.test(labels[labels.length - 1])) {
    throw new WorkspaceError("invalid_input", `Invalid domain name "${raw}": top-level domain cannot be all numeric.`);
  }
  return trimmed;
}

/** Validates an optional mail hostname (same strict hostname rules as domain). */
export function normalizeHostname(raw: string | undefined): string | undefined {
  if (!raw?.trim()) return undefined;
  return normalizeDomain(raw);
}

/** Validates a DKIM selector label (RFC 6376). */
export function normalizeSelector(raw: string | undefined): string | undefined {
  if (!raw?.trim()) return undefined;
  const cleaned = raw.trim().toLowerCase();
  if (cleaned.length > 63 || !SELECTOR_LABEL.test(cleaned) || cleaned.includes("..")) {
    throw new WorkspaceError("invalid_input", `Invalid DKIM selector "${raw}".`);
  }
  return cleaned;
}

/** Validates an optional IPv4 or IPv6 literal. */
export function normalizeIp(raw: string | undefined): string | undefined {
  if (!raw?.trim()) return undefined;
  const cleaned = raw.trim();
  if (isIP(cleaned) === 0) {
    throw new WorkspaceError("invalid_input", `Invalid IP address "${raw}".`);
  }
  return cleaned;
}

function parseIpv4Int(ip: string): number | undefined {
  if (!isIPv4(ip)) return undefined;
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return undefined;
  return (((parts[0] << 24) >>> 0) + (parts[1] << 16) + (parts[2] << 8) + parts[3]) >>> 0;
}

/** Parses any valid IPv6 literal (with `::` compression and optional embedded IPv4 tail) into 8 × 16-bit groups. */
function parseIpv6Groups(raw: string): number[] | undefined {
  const cleaned = raw.trim().toLowerCase();
  if (!isIPv6(cleaned)) return undefined;
  const zoneIdx = cleaned.indexOf("%");
  const addr = zoneIdx >= 0 ? cleaned.slice(0, zoneIdx) : cleaned;
  const halves = addr.split("::");
  if (halves.length > 2) return undefined;

  const parseSide = (side: string): number[] | undefined => {
    if (!side) return [];
    const parts = side.split(":");
    const groups: number[] = [];
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      if (part.includes(".")) {
        if (i !== parts.length - 1) return undefined;
        const v4 = parseIpv4Int(part);
        if (v4 === undefined) return undefined;
        groups.push((v4 >>> 16) & 0xffff, v4 & 0xffff);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(part)) return undefined;
        groups.push(Number.parseInt(part, 16));
      }
    }
    return groups;
  };

  const left = parseSide(halves[0]);
  const right = halves.length === 2 ? parseSide(halves[1]) : [];
  if (!left || !right) return undefined;

  if (halves.length === 1) {
    return left.length === 8 ? left : undefined;
  }
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return undefined;
  return [...left, ...Array.from({ length: missing }, () => 0), ...right];
}

function ipv6ToBigInt(groups: number[]): bigint {
  let value = 0n;
  for (const g of groups) value = (value << 16n) | BigInt(g);
  return value;
}

/** Canonical representation of an IPv4 or IPv6 address for reliable equality comparison. */
export function canonicalizeIp(ip: string): string {
  const cleaned = ip.trim().toLowerCase();
  const v4 = parseIpv4Int(cleaned);
  if (v4 !== undefined) {
    return `${(v4 >>> 24) & 0xff}.${(v4 >>> 16) & 0xff}.${(v4 >>> 8) & 0xff}.${v4 & 0xff}`;
  }
  const v6 = parseIpv6Groups(cleaned);
  if (v6) {
    return v6.map((g) => g.toString(16).padStart(4, "0")).join(":");
  }
  return cleaned;
}

/** Checks whether `ip` falls inside `network/prefix` for IPv4 or IPv6. */
function ipMatchesCidr(ip: string, network: string, prefix: number): boolean {
  const ipV4 = parseIpv4Int(ip);
  const netV4 = parseIpv4Int(network);
  if (ipV4 !== undefined && netV4 !== undefined) {
    if (prefix < 0 || prefix > 32) return false;
    if (prefix === 0) return true;
    const mask = (0xffffffff << (32 - prefix)) >>> 0;
    return ((ipV4 & mask) >>> 0) === ((netV4 & mask) >>> 0);
  }
  const ipV6 = parseIpv6Groups(ip);
  const netV6 = parseIpv6Groups(network);
  if (ipV6 && netV6) {
    if (prefix < 0 || prefix > 128) return false;
    if (prefix === 0) return true;
    const shift = BigInt(128 - prefix);
    return (ipv6ToBigInt(ipV6) >> shift) === (ipv6ToBigInt(netV6) >> shift);
  }
  return false;
}

function isPrivateOrReservedIpv4Int(v4: number): boolean {
  const a = (v4 >>> 24) & 0xff;
  const b = (v4 >>> 16) & 0xff;
  const c = (v4 >>> 8) & 0xff;
  if (a === 0 || a === 10 || a === 127) return true; // 0.0.0.0/8, 10.0.0.0/8, 127.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10 (includes 100.100.100.200)
  if (a === 169 && b === 254) return true; // link-local 169.254.0.0/16
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC 1918 172.16.0.0/12
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true; // IETF / TEST-NET-1
  if (a === 192 && b === 168) return true; // RFC 1918 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking 198.18.0.0/15
  if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3
  if (a >= 224) return true; // multicast + reserved
  return false;
}

/** Returns true for loopback, RFC 1918 private, CGNAT, link-local, documentation, multicast, ULA, NAT64, Teredo, 6to4, or mapped private IPv4/IPv6 addresses. */
export function isPrivateOrReservedIp(ip: string): boolean {
  const cleaned = ip.trim().toLowerCase();
  const v4 = parseIpv4Int(cleaned);
  if (v4 !== undefined) return isPrivateOrReservedIpv4Int(v4);

  const g = parseIpv6Groups(cleaned);
  if (!g) return true;

  const allZero0to5 = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0;
  // ::/128 (unspecified) and ::1/128 (loopback)
  if (allZero0to5 && g[6] === 0 && (g[7] === 0 || g[7] === 1)) return true;
  // IPv4-compatible ::/96 (deprecated) -> delegate embedded IPv4
  if (allZero0to5) return isPrivateOrReservedIpv4Int(((g[6] << 16) | g[7]) >>> 0);
  // IPv4-mapped ::ffff:0:0/96 -> delegate embedded IPv4
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0xffff) {
    return isPrivateOrReservedIpv4Int(((g[6] << 16) | g[7]) >>> 0);
  }
  // IPv4-translated ::ffff:0:0:0/96 -> delegate embedded IPv4
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0xffff && g[5] === 0) {
    return isPrivateOrReservedIpv4Int(((g[6] << 16) | g[7]) >>> 0);
  }
  // NAT64 well-known prefix 64:ff9b::/96 -> delegate embedded IPv4
  if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
    return isPrivateOrReservedIpv4Int(((g[6] << 16) | g[7]) >>> 0);
  }
  // NAT64 local-use 64:ff9b:1::/48
  if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0x0001) return true;
  // Discard-Only 100::/64
  if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return true;
  // Teredo 2001::/32
  if (g[0] === 0x2001 && g[1] === 0) return true;
  // Documentation 2001:db8::/32
  if (g[0] === 0x2001 && g[1] === 0x0db8) return true;
  // 6to4 2002::/16
  if (g[0] === 0x2002) return true;
  // Unique Local Addresses fc00::/7 (includes fd00:ec2::254)
  if ((g[0] & 0xfe00) === 0xfc00) return true;
  // Link-local fe80::/10
  if ((g[0] & 0xffc0) === 0xfe80) return true;
  // Deprecated site-local fec0::/10
  if ((g[0] & 0xffc0) === 0xfec0) return true;
  // Multicast ff00::/8
  if ((g[0] & 0xff00) === 0xff00) return true;

  return false;
}

const DNS_NOT_FOUND = new Set(["ENOTFOUND", "ENODATA", "ENOENT", "NXDOMAIN"]);

function withTimeout<T>(work: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(Object.assign(new Error("DNS lookup timed out."), { code: "ETIMEOUT" })), timeoutMs);
    work.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error) => { clearTimeout(timer); reject(error); },
    );
  });
}

async function safeDns<T>(work: Promise<T>, fallback: T, timeoutMs: number): Promise<T> {
  try {
    return await withTimeout(work, timeoutMs);
  } catch (error) {
    const code = (error as { code?: string } | undefined)?.code;
    if (code && DNS_NOT_FOUND.has(code)) return fallback;
    // Treat resolver timeouts/servfail as empty during individual checks so one failing RR does not abort all checks.
    return fallback;
  }
}

/** Production DNS resolver backed by Node's `node:dns/promises`. */
export function nodeDnsResolver(timeoutMs = DNS_TIMEOUT_MS): DnsResolver {
  return {
    resolveMx: (hostname) => safeDns(dns.resolveMx(hostname), [], timeoutMs),
    resolveTxt: (hostname) => safeDns(dns.resolveTxt(hostname), [], timeoutMs),
    resolve4: (hostname) => safeDns(dns.resolve4(hostname), [], timeoutMs),
    resolve6: (hostname) => safeDns(dns.resolve6(hostname), [], timeoutMs),
    reverse: (ip) => safeDns(dns.reverse(ip), [], timeoutMs),
  };
}

/** Deterministic in-memory fake DNS resolver for unit, API, and Playwright E2E tests (zero internet access). */
export function createFakeDnsResolver(fixture: FakeDnsFixture): DnsResolver {
  const norm = (name: string) => name.trim().toLowerCase().replace(/\.$/, "");
  const mxMap = new Map<string, MxRecord[]>();
  const txtMap = new Map<string, string[][]>();
  const aMap = new Map<string, string[]>();
  const aaaaMap = new Map<string, string[]>();
  const ptrMap = new Map<string, string[]>();
  const policyMap = new Map<string, string>();

  for (const [k, v] of Object.entries(fixture.mx ?? {})) {
    mxMap.set(norm(k), v.map((entry) => ({ exchange: entry.exchange, priority: entry.priority })));
  }
  for (const [k, v] of Object.entries(fixture.txt ?? {})) {
    txtMap.set(norm(k), v.map((entry) => (Array.isArray(entry) ? [...entry] : [entry])));
  }
  for (const [k, v] of Object.entries(fixture.a ?? {})) {
    aMap.set(norm(k), [...v]);
  }
  for (const [k, v] of Object.entries(fixture.aaaa ?? {})) {
    aaaaMap.set(norm(k), [...v]);
  }
  for (const [k, v] of Object.entries(fixture.ptr ?? {})) {
    ptrMap.set(canonicalizeIp(k), [...v]);
  }
  for (const [k, v] of Object.entries(fixture.mtaStsPolicies ?? {})) {
    policyMap.set(norm(k), v);
  }

  return {
    async resolveMx(hostname) { return (mxMap.get(norm(hostname)) ?? []).map((entry) => ({ ...entry })); },
    async resolveTxt(hostname) { return (txtMap.get(norm(hostname)) ?? []).map((chunks) => [...chunks]); },
    async resolve4(hostname) { return [...(aMap.get(norm(hostname)) ?? [])]; },
    async resolve6(hostname) { return [...(aaaaMap.get(norm(hostname)) ?? [])]; },
    async reverse(ip) { return [...(ptrMap.get(canonicalizeIp(ip)) ?? [])]; },
    ...(fixture.mtaStsPolicies ? {
      async fetchMtaStsPolicy(domain: string) { return policyMap.get(norm(domain)); },
    } : {}),
  };
}

/** Builds the actionable copy-paste DNS record blueprint for a company mail domain. */
export function buildExpectedDnsRecords(options: {
  domain: string;
  mailHost?: string;
  outboundIp?: string;
  dkimSelector?: string;
  dkimKeys?: ExpectedDkimKey[];
  stsId?: string;
}): DeliverabilityDnsRecord[] {
  const domain = normalizeDomain(options.domain);
  const mailHost = options.mailHost ? normalizeDomain(options.mailHost) : `mail.${domain}`;
  const spfParts = ["v=spf1", "mx"];
  if (mailHost) spfParts.push(`a:${mailHost}`);
  if (options.outboundIp) {
    spfParts.push(isIPv6(options.outboundIp) ? `ip6:${options.outboundIp}` : `ip4:${options.outboundIp}`);
  }
  spfParts.push("~all");

  const records: DeliverabilityDnsRecord[] = [
    {
      purpose: "mx",
      required: true,
      host: domain,
      type: "MX",
      priority: 10,
      value: mailHost,
      note: "Routes incoming internet mail for your domain to your mail server.",
    },
    {
      purpose: "spf",
      required: true,
      host: domain,
      type: "TXT",
      value: spfParts.join(" "),
      note: "Publish only ONE SPF TXT record per domain. Switch ~all to -all once all legitimate senders are included.",
    },
  ];

  const keys = options.dkimKeys?.length
    ? options.dkimKeys
    : [{ selector: options.dkimSelector ?? "default", keyType: "rsa" as const }];

  for (const key of keys) {
    const value = key.recordValue
      ?? (key.publicKey
        ? `v=DKIM1; k=${key.keyType ?? "rsa"}; p=${key.publicKey}`
        : `v=DKIM1; k=${key.keyType ?? "rsa"}; p=<paste-public-key-from-mail-server>`);
    records.push({
      purpose: "dkim",
      required: true,
      host: `${key.selector}._domainkey.${domain}`,
      type: "TXT",
      value,
      note: key.publicKey
        ? "Generated from your mail server's active DKIM signing key."
        : "Copy the active DKIM public key from your organization mail server into p=.",
    });
  }

  records.push(
    {
      purpose: "dmarc",
      required: true,
      host: `_dmarc.${domain}`,
      type: "TXT",
      value: `v=DMARC1; p=quarantine; adkim=r; aspf=r; pct=100; rua=mailto:dmarc-reports@${domain}`,
      note: "Start with p=none to monitor reports, then enforce p=quarantine or p=reject for Gmail and Microsoft 365 inbox placement.",
    },
    {
      purpose: "ptr",
      required: true,
      host: options.outboundIp ?? `<public-ip-of-${mailHost}>`,
      type: "PTR",
      value: mailHost,
      note: "Set at your hosting/ISP provider so reverse DNS for the outbound IP matches the mail server hostname (FCrDNS).",
    },
    {
      purpose: "mta_sts",
      required: false,
      host: `_mta-sts.${domain}`,
      type: "TXT",
      value: `v=STSv1; id=${options.stsId ?? "2026120501"}`,
      note: `Recommended: also host https://mta-sts.${domain}/.well-known/mta-sts.txt with mode: enforce and mx: ${mailHost}.`,
    },
    {
      purpose: "tls_rpt",
      required: false,
      host: `_smtp._tls.${domain}`,
      type: "TXT",
      value: `v=TLSRPTv1; rua=mailto:tls-reports@${domain}`,
      note: "Recommended: receives daily SMTP TLS negotiation failure reports from Gmail, Microsoft 365, and other senders.",
    },
  );

  return records;
}

function parseTagList(record: string): Map<string, string> {
  const tags = new Map<string, string>();
  for (const part of record.split(";")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim().toLowerCase();
    const value = trimmed.slice(eq + 1).trim();
    if (!tags.has(key)) tags.set(key, value);
  }
  return tags;
}

const stripTrailingDot = (host: string) => host.trim().toLowerCase().replace(/\.$/, "");

function isSafeDnsTarget(host: string): boolean {
  if (!host || host.length > 253 || host.includes("%")) return false;
  if (isIP(host) !== 0) return false;
  const labels = host.split(".");
  if (labels.length < 2) return false;
  return labels.every((label) => /^[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?$/i.test(label));
}

async function checkMx(
  domain: string,
  resolver: DnsResolver,
  expected: DeliverabilityDnsRecord,
  mailHost: string | undefined,
  allowPrivateIps: boolean,
): Promise<{ check: DeliverabilityCheck; primaryExchanges: string[]; resolvedIps: string[] }> {
  const raw = await resolver.resolveMx(domain);
  const valid = raw
    .filter((entry) => entry && typeof entry.exchange === "string" && stripTrailingDot(entry.exchange).length > 0)
    .sort((a, b) => a.priority - b.priority);
  const observed = valid.map((entry) => `${entry.priority} ${stripTrailingDot(entry.exchange)}`);

  if (!valid.length) {
    return {
      primaryExchanges: [],
      resolvedIps: [],
      check: {
        id: "mx",
        label: "MX",
        status: "fail",
        required: true,
        summary: "No MX records published.",
        detail: `DNS returned no usable MX records for ${domain}. External mail servers cannot deliver incoming mail or verify the sender domain.`,
        remediation: `Publish an MX record at ${domain} pointing to ${expected.value} with priority ${expected.priority ?? 10}.`,
        observed: [],
        expected,
      },
    };
  }

  const badPriority = valid.find((entry) => !Number.isInteger(entry.priority) || entry.priority < 0 || entry.priority > 65535);
  if (badPriority) {
    return {
      primaryExchanges: valid.map((e) => stripTrailingDot(e.exchange)),
      resolvedIps: [],
      check: {
        id: "mx",
        label: "MX",
        status: "fail",
        required: true,
        summary: "MX record has an invalid priority.",
        detail: `Priority ${badPriority.priority} for ${badPriority.exchange} is outside the valid 0–65535 range.`,
        remediation: "Set MX priority to a valid integer such as 10.",
        observed,
        expected,
      },
    };
  }

  const exchanges = valid.map((e) => stripTrailingDot(e.exchange));
  const resolvedIps: string[] = [];
  for (const exchange of exchanges.slice(0, 3)) {
    if (!allowPrivateIps && isInternalHostname(exchange)) continue;
    const [v4, v6] = await Promise.all([resolver.resolve4(exchange), resolver.resolve6(exchange)]);
    resolvedIps.push(...v4, ...v6);
  }
  const uniqueIps = [...new Set(resolvedIps)];
  const safeDisplayIps = allowPrivateIps ? uniqueIps : uniqueIps.filter((ip) => !isPrivateOrReservedIp(ip));

  if (mailHost && !exchanges.includes(mailHost)) {
    return {
      primaryExchanges: exchanges,
      resolvedIps: uniqueIps,
      check: {
        id: "mx",
        label: "MX",
        status: "fail",
        required: true,
        summary: `MX does not point to configured mail server (${mailHost}).`,
        detail: `Found MX ${observed.join(", ")}, which does not include ${mailHost}.`,
        remediation: `Update MX for ${domain} to point to ${mailHost} (priority 10).`,
        observed,
        expected,
      },
    };
  }

  if (!uniqueIps.length) {
    return {
      primaryExchanges: exchanges,
      resolvedIps: [],
      check: {
        id: "mx",
        label: "MX",
        status: "fail",
        required: true,
        summary: `MX host ${exchanges[0]} does not resolve to an A or AAAA address.`,
        detail: `DNS returned MX ${observed.join(", ")}, but no A or AAAA record was found for the mail exchange hostname.`,
        remediation: `Publish an A (and optionally AAAA) record for ${exchanges[0]} pointing to your mail server's public IP.`,
        observed,
        expected,
      },
    };
  }

  if (!allowPrivateIps && !safeDisplayIps.length) {
    return {
      primaryExchanges: exchanges,
      resolvedIps: uniqueIps,
      check: {
        id: "mx",
        label: "MX",
        status: "fail",
        required: true,
        summary: "MX resolves only to private or non-routable IP addresses.",
        detail: `Resolved ${exchanges[0]} exclusively to private/non-routable IP address(es), which cannot receive internet mail.`,
        remediation: `Point the A/AAAA record of ${exchanges[0]} to a public, static, routable IP address.`,
        observed,
        expected,
      },
    };
  }

  return {
    primaryExchanges: exchanges,
    resolvedIps: uniqueIps,
    check: {
      id: "mx",
      label: "MX",
      status: "pass",
      required: true,
      summary: `MX points to ${exchanges[0]} (${safeDisplayIps[0]}).`,
      detail: `Observed ${observed.join(", ")} resolving to ${safeDisplayIps.join(", ")}.`,
      observed,
      expected,
    },
  };
}

interface SpfAudit {
  lookups: number;
  hasPtr: boolean;
  allQualifier?: "+" | "-" | "~" | "?";
  hasRedirect: boolean;
  authorizesMailHost: boolean;
  syntaxErrors: string[];
  cycleDetected: boolean;
}

const SPF_TOKEN = /^([+\-~?])?(all|include|a|mx|ptr|ip4|ip6|exists)(?::([^/\s]+))?(?:\/(\d{1,3})(?:\/\/(\d{1,3}))?)?$/i;
const SPF_MODIFIER = /^([a-z][a-z0-9._-]*)=(.+)$/i;

async function auditSpfRecord(
  domain: string,
  record: string,
  resolver: DnsResolver,
  mailHost: string | undefined,
  outboundIps: string[],
  ancestors: Set<string>,
  budget: { lookups: number },
  allowPrivateIps: boolean,
): Promise<SpfAudit> {
  const result: SpfAudit = {
    lookups: budget.lookups,
    hasPtr: false,
    hasRedirect: false,
    authorizesMailHost: false,
    syntaxErrors: [],
    cycleDetected: false,
  };

  const tokens = record.trim().split(/\s+/).slice(1); // skip v=spf1
  const normalizedHost = mailHost ? stripTrailingDot(mailHost) : undefined;
  const canonicalIps = outboundIps.map(canonicalizeIp);
  const canonicalIpSet = new Set(canonicalIps);

  for (const token of tokens) {
    if (!token) continue;
    if (budget.lookups > SPF_MAX_LOOKUPS) break;

    const mod = SPF_MODIFIER.exec(token);
    if (mod) {
      const key = mod[1].toLowerCase();
      const val = stripTrailingDot(mod[2]);
      if (key === "redirect") {
        result.hasRedirect = true;
        budget.lookups += 1;
        result.lookups = budget.lookups;
        if (budget.lookups > SPF_MAX_LOOKUPS) break;
        if (!val) {
          result.syntaxErrors.push(`SPF redirect modifier is missing a domain ("${token}")`);
          continue;
        }
        if (val.includes("%")) continue; // SPF macro: skip live recursive lookup safely
        if (!isSafeDnsTarget(val) || (!allowPrivateIps && isInternalHostname(val))) {
          result.syntaxErrors.push(`Invalid SPF redirect domain "${val}"`);
          continue;
        }
        if (ancestors.has(val)) {
          result.cycleDetected = true;
          continue;
        }
        ancestors.add(val);
        try {
          const childTxt = (await resolver.resolveTxt(val)).map((c) => c.join(""));
          const childSpf = childTxt.find((t) => /^v=spf1(?:\s|$)/i.test(t.trim()));
          if (childSpf) {
            const child = await auditSpfRecord(val, childSpf, resolver, mailHost, outboundIps, ancestors, budget, allowPrivateIps);
            result.lookups = budget.lookups;
            result.hasPtr ||= child.hasPtr;
            result.authorizesMailHost ||= child.authorizesMailHost;
            result.allQualifier ??= child.allQualifier;
            result.syntaxErrors.push(...child.syntaxErrors);
            result.cycleDetected ||= child.cycleDetected;
          }
        } finally {
          ancestors.delete(val);
        }
      }
      continue;
    }

    const match = SPF_TOKEN.exec(token);
    if (!match) {
      result.syntaxErrors.push(`Unrecognized SPF term "${token}"`);
      continue;
    }
    const qualifier = (match[1] as "+" | "-" | "~" | "?" | undefined) ?? "+";
    const mechanism = match[2].toLowerCase();
    const target = match[3] ? stripTrailingDot(match[3]) : undefined;
    const prefix1 = match[4] !== undefined ? Number(match[4]) : undefined;
    const prefix2 = match[5] !== undefined ? Number(match[5]) : undefined;

    // Validate CIDR prefix bounds strictly per RFC 7208 §5.
    if (prefix1 !== undefined) {
      if (mechanism === "all" || mechanism === "include" || mechanism === "ptr" || mechanism === "exists") {
        result.syntaxErrors.push(`CIDR prefix is not valid on "${mechanism}" ("${token}")`);
        continue;
      }
      if ((mechanism === "ip4" || mechanism === "a" || mechanism === "mx") && prefix1 > 32) {
        result.syntaxErrors.push(`Invalid IPv4 CIDR prefix /${prefix1} in "${token}"`);
        continue;
      }
      if (mechanism === "ip6" && (prefix1 > 128 || prefix2 !== undefined)) {
        result.syntaxErrors.push(`Invalid IPv6 CIDR prefix in "${token}"`);
        continue;
      }
      if (mechanism === "ip4" && prefix2 !== undefined) {
        result.syntaxErrors.push(`Dual CIDR prefix is not valid on ip4 ("${token}")`);
        continue;
      }
    }
    if (prefix2 !== undefined && prefix2 > 128) {
      result.syntaxErrors.push(`Invalid IPv6 dual-CIDR prefix //${prefix2} in "${token}"`);
      continue;
    }

    if (mechanism === "all") {
      if (target) {
        result.syntaxErrors.push(`SPF all mechanism takes no target ("${token}")`);
        continue;
      }
      result.allQualifier = qualifier;
    } else if (mechanism === "include") {
      budget.lookups += 1;
      result.lookups = budget.lookups;
      if (budget.lookups > SPF_MAX_LOOKUPS) break;
      if (!target) {
        result.syntaxErrors.push(`SPF include mechanism is missing a target domain ("${token}")`);
        continue;
      }
      if (qualifier === "+") result.authorizesMailHost = true;
      if (target.includes("%")) continue; // SPF macro: cannot resolve statically
      if (!isSafeDnsTarget(target) || (!allowPrivateIps && isInternalHostname(target))) {
        result.syntaxErrors.push(`Invalid SPF include target "${target}"`);
        continue;
      }
      if (ancestors.has(target)) {
        result.cycleDetected = true;
        continue;
      }
      ancestors.add(target);
      try {
        const childTxt = (await resolver.resolveTxt(target)).map((c) => c.join(""));
        const childSpf = childTxt.find((t) => /^v=spf1(?:\s|$)/i.test(t.trim()));
        if (childSpf) {
          const child = await auditSpfRecord(target, childSpf, resolver, mailHost, outboundIps, ancestors, budget, allowPrivateIps);
          result.lookups = budget.lookups;
          result.hasPtr ||= child.hasPtr;
          result.syntaxErrors.push(...child.syntaxErrors);
          result.cycleDetected ||= child.cycleDetected;
        }
      } finally {
        ancestors.delete(target);
      }
    } else if (mechanism === "a") {
      budget.lookups += 1;
      result.lookups = budget.lookups;
      if (budget.lookups > SPF_MAX_LOOKUPS) break;
      if (qualifier === "+") {
        const aHost = target ?? domain;
        if (!normalizedHost || aHost === normalizedHost) {
          result.authorizesMailHost = true;
        } else if (!aHost.includes("%") && isSafeDnsTarget(aHost) && (allowPrivateIps || !isInternalHostname(aHost))) {
          const [v4, v6] = await Promise.all([resolver.resolve4(aHost), resolver.resolve6(aHost)]);
          const resolved = [...v4, ...v6];
          if (resolved.some((ip) => {
            if (canonicalIpSet.has(canonicalizeIp(ip))) return true;
            if (prefix1 !== undefined && isIPv4(ip)) return outboundIps.some((o) => ipMatchesCidr(o, ip, prefix1));
            if (prefix2 !== undefined && isIPv6(ip)) return outboundIps.some((o) => ipMatchesCidr(o, ip, prefix2));
            return false;
          })) {
            result.authorizesMailHost = true;
          }
        }
      }
    } else if (mechanism === "mx") {
      budget.lookups += 1;
      result.lookups = budget.lookups;
      if (budget.lookups > SPF_MAX_LOOKUPS) break;
      if (qualifier === "+") result.authorizesMailHost = true;
    } else if (mechanism === "ptr") {
      budget.lookups += 1;
      result.lookups = budget.lookups;
      result.hasPtr = true;
      if (budget.lookups > SPF_MAX_LOOKUPS) break;
    } else if (mechanism === "exists") {
      budget.lookups += 1;
      result.lookups = budget.lookups;
      if (budget.lookups > SPF_MAX_LOOKUPS) break;
    } else if (mechanism === "ip4" || mechanism === "ip6") {
      if (!target || (mechanism === "ip4" && !isIPv4(target)) || (mechanism === "ip6" && !isIPv6(target))) {
        result.syntaxErrors.push(`Invalid ${mechanism} mechanism "${token}"`);
      } else if (qualifier === "+") {
        const effectivePrefix = prefix1 ?? (mechanism === "ip4" ? 32 : 128);
        if (!normalizedHost || outboundIps.some((o) => ipMatchesCidr(o, target, effectivePrefix))) {
          result.authorizesMailHost = true;
        }
      }
    }
  }

  result.lookups = budget.lookups;
  return result;
}

async function checkSpf(
  domain: string,
  resolver: DnsResolver,
  expected: DeliverabilityDnsRecord,
  mailHost: string | undefined,
  outboundIps: string[],
  allowPrivateIps: boolean,
): Promise<DeliverabilityCheck> {
  const txtRecords = (await resolver.resolveTxt(domain)).map((chunks) => chunks.join(""));
  const spfRecords = txtRecords.filter((entry) => /^v=spf1(?:\s|$)/i.test(entry.trim()));

  if (spfRecords.length === 0) {
    return {
      id: "spf",
      label: "SPF",
      status: "fail",
      required: true,
      summary: "No SPF record published.",
      detail: `No TXT record starting with v=spf1 was found at ${domain}. Gmail and Microsoft 365 require SPF or DKIM authentication and frequently quarantine unauthenticated mail.`,
      remediation: `Publish a single TXT record at ${domain}: ${expected.value}`,
      observed: [],
      expected,
    };
  }

  if (spfRecords.length > 1) {
    return {
      id: "spf",
      label: "SPF",
      status: "fail",
      required: true,
      summary: `Multiple SPF records found (${spfRecords.length}).`,
      detail: "RFC 7208 section 3.2 forbids multiple v=spf1 TXT records on one domain; receivers return PermError and reject or spam-folder mail.",
      remediation: `Merge all sending mechanisms into a single v=spf1 TXT record at ${domain} and delete the duplicates.`,
      observed: spfRecords,
      expected,
    };
  }

  const spf = spfRecords[0].trim();
  const budget = { lookups: 0 };
  const audit = await auditSpfRecord(domain, spf, resolver, mailHost, outboundIps, new Set([domain]), budget, allowPrivateIps);

  if (audit.syntaxErrors.length) {
    return {
      id: "spf",
      label: "SPF",
      status: "fail",
      required: true,
      summary: "SPF record contains syntax errors.",
      detail: audit.syntaxErrors.join("; "),
      remediation: `Fix the malformed SPF terms at ${domain}, e.g. ${expected.value}`,
      observed: spfRecords,
      expected,
    };
  }

  if (audit.cycleDetected || audit.lookups > SPF_MAX_LOOKUPS) {
    return {
      id: "spf",
      label: "SPF",
      status: "fail",
      required: true,
      summary: audit.cycleDetected
        ? "SPF record contains an include/redirect loop."
        : `SPF exceeds RFC 7208 limit of 10 DNS lookups (>${SPF_MAX_LOOKUPS} lookups).`,
      detail: "RFC 7208 section 4.6.4 limits SPF evaluation to 10 DNS-querying mechanisms; exceeding 10 produces PermError at Gmail and Microsoft 365.",
      remediation: "Flatten unused includes or replace redundant a/mx/include lookups with ip4:/ip6: mechanisms so total DNS lookups stay at or below 10.",
      observed: spfRecords,
      expected,
    };
  }

  if (audit.allQualifier === "+") {
    return {
      id: "spf",
      label: "SPF",
      status: "fail",
      required: true,
      summary: "SPF uses dangerous +all (allows any server to spoof your domain).",
      detail: `"+all" authorizes every IP address on the internet to send mail as ${domain}, defeating SPF protection and triggering spam filters.`,
      remediation: `Replace +all with ~all (softfail) or -all (hardfail) at ${domain}.`,
      observed: spfRecords,
      expected,
    };
  }

  const warnings: string[] = [];
  if (audit.allQualifier === "?") warnings.push("SPF ends with neutral ?all instead of ~all or -all.");
  else if (!audit.allQualifier && !audit.hasRedirect) warnings.push("SPF has no terminal all mechanism (~all or -all).");
  if (audit.hasPtr) warnings.push("SPF uses the deprecated ptr mechanism (RFC 7208 §5.5).");
  if (mailHost && !audit.authorizesMailHost) warnings.push(`SPF does not explicitly authorize configured mail host ${mailHost} or its IP.`);

  if (warnings.length) {
    return {
      id: "spf",
      label: "SPF",
      status: "warn",
      required: true,
      summary: warnings[0],
      detail: `${warnings.join(" ")} (${audit.lookups}/10 DNS lookups used.)`,
      remediation: `Update your SPF TXT record at ${domain} to authorize your mail server and end with ~all or -all (e.g. ${expected.value}).`,
      observed: spfRecords,
      expected,
    };
  }

  return {
    id: "spf",
    label: "SPF",
    status: "pass",
    required: true,
    summary: `Valid SPF (${audit.allQualifier ? `${audit.allQualifier}all` : "redirect"}, ${audit.lookups}/10 DNS lookups).`,
    detail: spf,
    observed: spfRecords,
    expected,
  };
}

const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;

async function checkDkim(
  domain: string,
  resolver: DnsResolver,
  expectedRecords: DeliverabilityDnsRecord[],
  expectedKeys: ExpectedDkimKey[],
  fallbackSelector: string,
): Promise<DeliverabilityCheck> {
  const targets: ExpectedDkimKey[] = expectedKeys.length
    ? expectedKeys
    : [{ selector: fallbackSelector }];
  const primaryExpected = expectedRecords.find((r) => r.purpose === "dkim");
  const observedAll: string[] = [];
  const failures: string[] = [];
  const warnings: string[] = [];
  const passedSelectors: string[] = [];

  for (const target of targets) {
    const host = `${target.selector}._domainkey.${domain}`;
    const txt = (await resolver.resolveTxt(host)).map((chunks) => chunks.join("").trim()).filter(Boolean);
    observedAll.push(...txt.map((v) => `${host}: ${v}`));

    if (!txt.length) {
      failures.push(`No DKIM TXT record published at ${host}.`);
      continue;
    }

    const record = txt.find((entry) => /\bp=/i.test(entry) || /^v=dkim1/i.test(entry)) ?? txt[0];
    const tags = parseTagList(record);
    const version = tags.get("v");
    if (version !== undefined && version.toUpperCase() !== "DKIM1") {
      failures.push(`DKIM record at ${host} has invalid version v=${version} (expected DKIM1).`);
      continue;
    }

    const keyType = (tags.get("k") ?? "rsa").toLowerCase();
    if (keyType !== "rsa" && keyType !== "ed25519") {
      failures.push(`DKIM record at ${host} specifies unsupported key type k=${keyType} (expected rsa or ed25519).`);
      continue;
    }

    if (!tags.has("p")) {
      failures.push(`DKIM record at ${host} is missing required public key tag p=.`);
      continue;
    }

    const pub = (tags.get("p") ?? "").replace(/\s+/g, "");
    if (!pub) {
      failures.push(`DKIM key at ${host} is revoked (empty p= tag).`);
      continue;
    }

    if (pub.length % 4 !== 0 || !BASE64_PATTERN.test(pub)) {
      failures.push(`DKIM public key at ${host} is not valid base64.`);
      continue;
    }

    const decoded = Buffer.from(pub, "base64");
    const minBytes = keyType === "ed25519" ? 32 : 128;
    if (decoded.byteLength < minBytes) {
      failures.push(`DKIM ${keyType} public key at ${host} is too short (${decoded.byteLength} bytes).`);
      continue;
    }

    if (target.publicKey) {
      const wanted = target.publicKey.replace(/\s+/g, "");
      if (pub !== wanted) {
        failures.push(`Published DKIM public key at ${host} does not match the active signing key on the mail server.`);
        continue;
      }
    }

    if (keyType === "rsa" && decoded.byteLength < 256) {
      warnings.push(`DKIM RSA key at ${host} is smaller than 2048 bits; Gmail and Microsoft 365 recommend 2048-bit RSA or Ed25519 keys.`);
    }

    passedSelectors.push(target.selector);
  }

  if (failures.length) {
    return {
      id: "dkim",
      label: "DKIM",
      status: "fail",
      required: true,
      summary: failures[0],
      detail: failures.join(" "),
      remediation: primaryExpected
        ? `Publish TXT record at ${primaryExpected.host} with value: ${primaryExpected.value}`
        : `Publish a valid v=DKIM1 TXT record at ${targets[0].selector}._domainkey.${domain}.`,
      observed: observedAll,
      expected: primaryExpected,
    };
  }

  if (warnings.length) {
    return {
      id: "dkim",
      label: "DKIM",
      status: "warn",
      required: true,
      summary: warnings[0],
      detail: warnings.join(" "),
      remediation: "Rotate to a 2048-bit RSA or Ed25519 DKIM signing key in the mail server and publish the new selector.",
      observed: observedAll,
      expected: primaryExpected,
    };
  }

  return {
    id: "dkim",
    label: "DKIM",
    status: "pass",
    required: true,
    summary: `Valid DKIM public key published for selector${passedSelectors.length > 1 ? "s" : ""} ${passedSelectors.join(", ")}.`,
    detail: targets.some((t) => t.publicKey)
      ? "DNS public key matches the mail server's active signing key."
      : "DNS TXT record contains a valid DKIM1 public key.",
    observed: observedAll,
    expected: primaryExpected,
  };
}

async function checkDmarc(
  domain: string,
  resolver: DnsResolver,
  expected: DeliverabilityDnsRecord,
): Promise<{ check: DeliverabilityCheck; enforcing: boolean }> {
  const host = `_dmarc.${domain}`;
  const txtRecords = (await resolver.resolveTxt(host)).map((chunks) => chunks.join("").trim());
  const dmarcRecords = txtRecords.filter((entry) => /^v=dmarc1\s*;/i.test(entry));

  if (dmarcRecords.length === 0) {
    return {
      enforcing: false,
      check: {
        id: "dmarc",
        label: "DMARC",
        status: "fail",
        required: true,
        summary: "No DMARC record published.",
        detail: `No v=DMARC1 TXT record was found at ${host}. Gmail, Yahoo, and Microsoft 365 require DMARC for domain authentication and inbox placement.`,
        remediation: `Publish TXT record at ${host}: ${expected.value}`,
        observed: [],
        expected,
      },
    };
  }

  if (dmarcRecords.length > 1) {
    return {
      enforcing: false,
      check: {
        id: "dmarc",
        label: "DMARC",
        status: "fail",
        required: true,
        summary: `Multiple DMARC records found (${dmarcRecords.length}).`,
        detail: `RFC 7489 section 6.6.3 requires exactly one v=DMARC1 TXT record at ${host}; multiple records cause DMARC evaluation to be discarded.`,
        remediation: `Remove duplicate _dmarc.${domain} TXT records and keep a single valid v=DMARC1 record.`,
        observed: dmarcRecords,
        expected,
      },
    };
  }

  const record = dmarcRecords[0];
  const tags = parseTagList(record);
  const policy = tags.get("p")?.toLowerCase();
  if (!policy || !["none", "quarantine", "reject"].includes(policy)) {
    return {
      enforcing: false,
      check: {
        id: "dmarc",
        label: "DMARC",
        status: "fail",
        required: true,
        summary: `Invalid or missing DMARC policy (p=${policy ?? "missing"}).`,
        detail: "DMARC requires p=none, p=quarantine, or p=reject.",
        remediation: `Set p=quarantine or p=reject (or p=none during initial monitoring) at ${host}.`,
        observed: dmarcRecords,
        expected,
      },
    };
  }

  const adkim = tags.get("adkim")?.toLowerCase();
  const aspf = tags.get("aspf")?.toLowerCase();
  if ((adkim && adkim !== "r" && adkim !== "s") || (aspf && aspf !== "r" && aspf !== "s")) {
    return {
      enforcing: false,
      check: {
        id: "dmarc",
        label: "DMARC",
        status: "fail",
        required: true,
        summary: "Invalid DMARC alignment tag (adkim/aspf must be r or s).",
        detail: `Found adkim=${adkim ?? "default(r)"}, aspf=${aspf ?? "default(r)"}.`,
        remediation: `Use r (relaxed) or s (strict) for adkim and aspf at ${host}.`,
        observed: dmarcRecords,
        expected,
      },
    };
  }

  const pctRaw = tags.get("pct");
  let pct = 100;
  if (pctRaw !== undefined) {
    if (!/^\d+$/.test(pctRaw) || Number(pctRaw) < 0 || Number(pctRaw) > 100) {
      return {
        enforcing: false,
        check: {
          id: "dmarc",
          label: "DMARC",
          status: "fail",
          required: true,
          summary: `Invalid DMARC percentage (pct=${pctRaw}).`,
          detail: "DMARC pct must be an integer between 0 and 100.",
          remediation: `Set pct=100 (or omit pct) in ${host}.`,
          observed: dmarcRecords,
          expected,
        },
      };
    }
    pct = Number(pctRaw);
  }

  const rua = tags.get("rua");
  const ruaUris = rua ? rua.split(",").map((u) => u.trim()).filter(Boolean) : [];
  const invalidRua = ruaUris.find((u) => !/^mailto:[^\s@]+@[^\s@]+$/i.test(u));
  if (invalidRua) {
    return {
      enforcing: false,
      check: {
        id: "dmarc",
        label: "DMARC",
        status: "fail",
        required: true,
        summary: `Invalid DMARC aggregate report URI (${invalidRua}).`,
        detail: "Each rua= entry must be a valid mailto: address.",
        remediation: `Set rua=mailto:dmarc-reports@${domain} at ${host}.`,
        observed: dmarcRecords,
        expected,
      },
    };
  }

  const enforcing = (policy === "quarantine" || policy === "reject") && pct === 100;
  const warnings: string[] = [];
  if (policy === "none") {
    warnings.push("DMARC policy is monitoring-only (p=none); upgrade to p=quarantine or p=reject to protect domain reputation.");
  } else if (pct < 100) {
    warnings.push(`DMARC enforcement applies to only ${pct}% of messages (pct=${pct}); raise to pct=100 when ready.`);
  }
  if (!ruaUris.length) {
    warnings.push("DMARC has no rua= reporting address; add rua=mailto:... to receive aggregate failure reports.");
  }

  if (warnings.length) {
    return {
      enforcing,
      check: {
        id: "dmarc",
        label: "DMARC",
        status: "warn",
        required: true,
        summary: warnings[0],
        detail: `${warnings.join(" ")} (Alignment: adkim=${adkim ?? "r"}, aspf=${aspf ?? "r"}.)`,
        remediation: `Recommended record at ${host}: ${expected.value}`,
        observed: dmarcRecords,
        expected,
      },
    };
  }

  return {
    enforcing,
    check: {
      id: "dmarc",
      label: "DMARC",
      status: "pass",
      required: true,
      summary: `Enforcing DMARC policy (p=${policy}, adkim=${adkim ?? "r"}, aspf=${aspf ?? "r"}) with aggregate reporting.`,
      detail: record,
      observed: dmarcRecords,
      expected,
    },
  };
}

async function checkPtr(
  resolver: DnsResolver,
  expected: DeliverabilityDnsRecord,
  mailHost: string | undefined,
  candidateIps: string[],
  allowPrivateIps: boolean,
): Promise<DeliverabilityCheck> {
  if (!candidateIps.length) {
    return {
      id: "ptr",
      label: "Reverse DNS (PTR / FCrDNS)",
      status: "fail",
      required: true,
      summary: "Could not determine outbound mail server IP address.",
      detail: mailHost
        ? `No A or AAAA address resolved for mail server host ${mailHost}.`
        : "No mail server host or MX IP was available to verify reverse DNS (PTR).",
      remediation: `Configure a public mail hostname with an A/AAAA record and matching PTR record (${expected.value}).`,
      observed: [],
      expected,
    };
  }

  const targetIp = candidateIps[0];
  if (!allowPrivateIps && isPrivateOrReservedIp(targetIp)) {
    return {
      id: "ptr",
      label: "Reverse DNS (PTR / FCrDNS)",
      status: "fail",
      required: true,
      summary: "Outbound IP is private or non-routable.",
      detail: "Internet receivers (Gmail, Microsoft 365) require a public static IP with forward-confirmed reverse DNS.",
      remediation: `Assign a public static IP to ${mailHost ?? expected.value} and ask your hosting/ISP provider to set its PTR record to ${expected.value}.`,
      observed: [],
      expected,
    };
  }

  const ptrs = (await resolver.reverse(targetIp)).map(stripTrailingDot).filter(Boolean);
  if (!ptrs.length) {
    return {
      id: "ptr",
      label: "Reverse DNS (PTR / FCrDNS)",
      status: "fail",
      required: true,
      summary: `No PTR (reverse DNS) record found for ${targetIp}.`,
      detail: `Mail sent from ${targetIp} without a PTR record is routinely rejected (550) or placed in spam by Gmail and Microsoft 365.`,
      remediation: `Ask your cloud/ISP provider to set the PTR record of ${targetIp} to ${mailHost ?? expected.value}.`,
      observed: [],
      expected: { ...expected, host: targetIp },
    };
  }

  if (mailHost && !ptrs.includes(mailHost)) {
    return {
      id: "ptr",
      label: "Reverse DNS (PTR / FCrDNS)",
      status: "fail",
      required: true,
      summary: `PTR (${ptrs[0]}) does not match mail server hostname (${mailHost}).`,
      detail: `Reverse lookup of ${targetIp} returned ${ptrs.join(", ")}, which does not match expected HELO/hostname ${mailHost}.`,
      remediation: `Update the PTR record for ${targetIp} at your hosting provider to ${mailHost}.`,
      observed: ptrs,
      expected: { ...expected, host: targetIp },
    };
  }

  const ptrHost = mailHost && ptrs.includes(mailHost) ? mailHost : ptrs[0];
  if (!allowPrivateIps && isInternalHostname(ptrHost)) {
    return {
      id: "ptr",
      label: "Reverse DNS (PTR / FCrDNS)",
      status: "fail",
      required: true,
      summary: `PTR hostname (${ptrHost}) uses a reserved/internal domain.`,
      detail: "Public internet mail servers must use a publicly routable FQDN in PTR records.",
      remediation: `Update the PTR record for ${targetIp} to ${mailHost ?? expected.value}.`,
      observed: ptrs,
      expected: { ...expected, host: targetIp },
    };
  }

  const forwardIps = isIPv6(targetIp)
    ? await resolver.resolve6(ptrHost)
    : await resolver.resolve4(ptrHost);
  const canonicalTarget = canonicalizeIp(targetIp);
  const confirmed = forwardIps.some((ip) => canonicalizeIp(ip) === canonicalTarget);

  if (!confirmed) {
    const safeForward = allowPrivateIps ? forwardIps : forwardIps.filter((ip) => !isPrivateOrReservedIp(ip));
    return {
      id: "ptr",
      label: "Reverse DNS (PTR / FCrDNS)",
      status: "fail",
      required: true,
      summary: `Forward-confirmed reverse DNS (FCrDNS) failed for ${ptrHost}.`,
      detail: `${targetIp} reverses to ${ptrHost}, but ${ptrHost} resolves to ${safeForward.length ? safeForward.join(", ") : "no matching public IP"} instead of ${targetIp}.`,
      remediation: `Ensure the ${isIPv6(targetIp) ? "AAAA" : "A"} record for ${ptrHost} includes ${targetIp}.`,
      observed: [...ptrs, ...safeForward.map((ip) => `${ptrHost} -> ${ip}`)],
      expected: { ...expected, host: targetIp },
    };
  }

  return {
    id: "ptr",
    label: "Reverse DNS (PTR / FCrDNS)",
    status: "pass",
    required: true,
    summary: `FCrDNS verified: ${targetIp} ↔ ${ptrHost}.`,
    detail: `PTR matches mail server hostname and resolves forward back to ${targetIp}.`,
    observed: ptrs,
    expected: { ...expected, host: targetIp },
  };
}

async function checkMtaSts(
  domain: string,
  resolver: DnsResolver,
  expected: DeliverabilityDnsRecord,
  checkPolicy: boolean,
): Promise<DeliverabilityCheck> {
  const host = `_mta-sts.${domain}`;
  const txtRecords = (await resolver.resolveTxt(host)).map((chunks) => chunks.join("").trim()).filter(Boolean);
  const stsRecords = txtRecords.filter((entry) => /^v=stsv1\s*;/i.test(entry));

  if (!stsRecords.length) {
    return {
      id: "mta_sts",
      label: "MTA-STS",
      status: "warn",
      required: false,
      summary: "MTA-STS TXT record is not published (recommended).",
      detail: `No v=STSv1 TXT record found at ${host}. MTA-STS protects incoming SMTP delivery against TLS downgrade attacks.`,
      remediation: `Publish TXT record at ${host}: ${expected.value} and host https://mta-sts.${domain}/.well-known/mta-sts.txt.`,
      observed: [],
      expected,
    };
  }

  if (stsRecords.length > 1) {
    return {
      id: "mta_sts",
      label: "MTA-STS",
      status: "fail",
      required: false,
      summary: `Multiple MTA-STS TXT records found (${stsRecords.length}).`,
      detail: `RFC 8461 requires a single v=STSv1 TXT record at ${host}.`,
      remediation: `Keep only one _mta-sts.${domain} TXT record.`,
      observed: stsRecords,
      expected,
    };
  }

  const tags = parseTagList(stsRecords[0]);
  const id = tags.get("id");
  if (!id || !/^[A-Za-z0-9]{1,32}$/.test(id)) {
    return {
      id: "mta_sts",
      label: "MTA-STS",
      status: "fail",
      required: false,
      summary: "Malformed MTA-STS TXT record (missing or invalid id=).",
      detail: `RFC 8461 requires id=<1..32 alphanumeric characters> in ${host}.`,
      remediation: `Update ${host} to ${expected.value}.`,
      observed: stsRecords,
      expected,
    };
  }

  if (checkPolicy && resolver.fetchMtaStsPolicy) {
    const policyText = await resolver.fetchMtaStsPolicy(domain).catch(() => undefined);
    if (!policyText) {
      return {
        id: "mta_sts",
        label: "MTA-STS",
        status: "warn",
        required: false,
        summary: `MTA-STS TXT present (id=${id}), but policy file could not be fetched.`,
        detail: `Expected HTTPS policy file at https://mta-sts.${domain}/.well-known/mta-sts.txt.`,
        remediation: `Serve a valid STSv1 policy over HTTPS at https://mta-sts.${domain}/.well-known/mta-sts.txt.`,
        observed: stsRecords,
        expected,
      };
    }
    const lines = policyText.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    const hasVersion = lines.some((line) => /^version:\s*STSv1$/i.test(line));
    const modeMatch = lines.map((line) => /^mode:\s*(enforce|testing|none)$/i.exec(line)).find(Boolean);
    const hasMx = lines.some((line) => /^mx:\s*\S+$/i.test(line));
    const hasMaxAge = lines.some((line) => /^max_age:\s*\d+$/i.test(line));
    if (!hasVersion || !modeMatch || !hasMx || !hasMaxAge) {
      return {
        id: "mta_sts",
        label: "MTA-STS",
        status: "fail",
        required: false,
        summary: "MTA-STS HTTPS policy file is malformed.",
        detail: "Policy file must contain version: STSv1, mode: enforce|testing|none, at least one mx:, and max_age:.",
        remediation: `Fix https://mta-sts.${domain}/.well-known/mta-sts.txt per RFC 8461.`,
        observed: stsRecords,
        expected,
      };
    }
    const mode = modeMatch[1].toLowerCase();
    if (mode !== "enforce") {
      return {
        id: "mta_sts",
        label: "MTA-STS",
        status: "warn",
        required: false,
        summary: `MTA-STS policy is in mode: ${mode} (id=${id}).`,
        detail: `Upgrade mode from ${mode} to enforce once TLS reports confirm zero delivery errors.`,
        remediation: `Update mode: enforce in https://mta-sts.${domain}/.well-known/mta-sts.txt and bump the TXT id=.`,
        observed: stsRecords,
        expected,
      };
    }
    return {
      id: "mta_sts",
      label: "MTA-STS",
      status: "pass",
      required: false,
      summary: `MTA-STS enforced (id=${id}).`,
      detail: "TXT record and HTTPS STSv1 policy (mode: enforce) verified.",
      observed: stsRecords,
      expected,
    };
  }

  return {
    id: "mta_sts",
    label: "MTA-STS",
    status: "pass",
    required: false,
    summary: `MTA-STS TXT record published (id=${id}).`,
    detail: checkPolicy
      ? `${stsRecords[0]} (HTTPS policy fetch at https://mta-sts.${domain}/.well-known/mta-sts.txt was not executed by this resolver.)`
      : stsRecords[0],
    observed: stsRecords,
    expected,
  };
}

async function checkTlsRpt(
  domain: string,
  resolver: DnsResolver,
  expected: DeliverabilityDnsRecord,
): Promise<DeliverabilityCheck> {
  const host = `_smtp._tls.${domain}`;
  const txtRecords = (await resolver.resolveTxt(host)).map((chunks) => chunks.join("").trim()).filter(Boolean);
  const rptRecords = txtRecords.filter((entry) => /^v=tlsrptv1\s*;/i.test(entry));

  if (!rptRecords.length) {
    return {
      id: "tls_rpt",
      label: "TLS-RPT",
      status: "warn",
      required: false,
      summary: "SMTP TLS Reporting (TLS-RPT) is not published (recommended).",
      detail: `No v=TLSRPTv1 TXT record found at ${host}.`,
      remediation: `Publish TXT record at ${host}: ${expected.value}`,
      observed: [],
      expected,
    };
  }

  if (rptRecords.length > 1) {
    return {
      id: "tls_rpt",
      label: "TLS-RPT",
      status: "fail",
      required: false,
      summary: `Multiple TLS-RPT TXT records found (${rptRecords.length}).`,
      detail: `RFC 8460 section 3 requires a single v=TLSRPTv1 TXT record at ${host}.`,
      remediation: `Keep only one _smtp._tls.${domain} TXT record.`,
      observed: rptRecords,
      expected,
    };
  }

  const tags = parseTagList(rptRecords[0]);
  const rua = tags.get("rua");
  const uris = rua ? rua.split(",").map((u) => u.trim()).filter(Boolean) : [];
  if (!uris.length || uris.some((u) => !/^(?:mailto:[^\s@]+@[^\s@]+|https:\/\/\S+)$/i.test(u))) {
    return {
      id: "tls_rpt",
      label: "TLS-RPT",
      status: "fail",
      required: false,
      summary: "Malformed TLS-RPT record (missing or invalid rua= URI).",
      detail: `RFC 8460 requires rua= with mailto: or https:// reporting URIs in ${host}.`,
      remediation: `Update ${host} to ${expected.value}.`,
      observed: rptRecords,
      expected,
    };
  }

  return {
    id: "tls_rpt",
    label: "TLS-RPT",
    status: "pass",
    required: false,
    summary: `Valid TLS-RPT reporting record published (${uris.join(", ")}).`,
    detail: rptRecords[0],
    observed: rptRecords,
    expected,
  };
}

async function checkBimi(
  domain: string,
  resolver: DnsResolver,
  dmarcEnforcing: boolean,
): Promise<DeliverabilityCheck> {
  const host = `default._bimi.${domain}`;
  const expected: DeliverabilityDnsRecord = {
    purpose: "bimi",
    required: false,
    host,
    type: "TXT",
    value: `v=BIMI1; l=https://${domain}/brand-logo.svg; a=`,
    note: "Optional: displays your verified SVG brand logo in Gmail and Apple Mail once DMARC is enforcing (p=quarantine or p=reject).",
  };
  const txtRecords = (await resolver.resolveTxt(host)).map((chunks) => chunks.join("").trim()).filter(Boolean);
  const bimiRecords = txtRecords.filter((entry) => /^v=bimi1\s*;/i.test(entry));

  if (!bimiRecords.length) {
    return {
      id: "bimi",
      label: "BIMI",
      status: "pass",
      required: false,
      summary: "Not configured (optional).",
      detail: `Optional brand logo indicator at ${host} is not published; does not affect inbox delivery.`,
      observed: [],
      expected,
    };
  }

  const tags = parseTagList(bimiRecords[0]);
  const logo = tags.get("l") ?? "";
  const authority = tags.get("a") ?? "";
  if (logo && !/^https:\/\/\S+\.svg(?:\?.*)?$/i.test(logo)) {
    return {
      id: "bimi",
      label: "BIMI",
      status: "fail",
      required: false,
      summary: "BIMI logo URL (l=) must be an HTTPS SVG Tiny P/S URL.",
      detail: `Found l=${logo} in ${host}.`,
      remediation: `Host an SVG Tiny P/S logo over HTTPS and update l= in ${host}.`,
      observed: bimiRecords,
      expected,
    };
  }
  if (authority && !/^https:\/\/\S+$/i.test(authority)) {
    return {
      id: "bimi",
      label: "BIMI",
      status: "fail",
      required: false,
      summary: "BIMI VMC authority URL (a=) must be an HTTPS URL or empty.",
      detail: `Found a=${authority} in ${host}.`,
      remediation: `Set a= to your HTTPS VMC PEM URL or leave a= empty in ${host}.`,
      observed: bimiRecords,
      expected,
    };
  }
  if (!dmarcEnforcing) {
    return {
      id: "bimi",
      label: "BIMI",
      status: "warn",
      required: false,
      summary: "BIMI is published, but DMARC is not yet enforcing (p=quarantine/reject at pct=100).",
      detail: "Receivers ignore BIMI unless DMARC enforces p=quarantine or p=reject with pct=100.",
      remediation: `Upgrade _dmarc.${domain} to p=quarantine or p=reject with pct=100.`,
      observed: bimiRecords,
      expected,
    };
  }

  return {
    id: "bimi",
    label: "BIMI",
    status: "pass",
    required: false,
    summary: "Valid BIMI record published with enforcing DMARC.",
    detail: bimiRecords[0],
    observed: bimiRecords,
    expected,
  };
}

const CHECK_WEIGHTS: Record<DeliverabilityCheck["id"], number> = {
  mx: 20,
  spf: 20,
  dkim: 20,
  dmarc: 20,
  ptr: 12,
  mta_sts: 4,
  tls_rpt: 4,
  bimi: 0,
};

/** Executes the full live DNS deliverability verification suite for one domain using the given resolver. */
export async function verifyDeliverability(
  input: DeliverabilityInput,
  resolver: DnsResolver = nodeDnsResolver(),
): Promise<DeliverabilityReport> {
  const domain = normalizeDomain(input.domain);
  const mailHost = normalizeHostname(input.mailHost);
  const outboundIp = normalizeIp(input.outboundIp);
  const dkimSelector = normalizeSelector(input.dkimSelector) ?? input.dkimKeys?.[0]?.selector ?? "default";
  const allowPrivateIps = Boolean(input.allowPrivateIps);

  if (!allowPrivateIps) {
    if (isInternalHostname(domain)) {
      throw new WorkspaceError("invalid_input", `Domain "${domain}" uses a reserved or internal suffix and cannot be checked for public deliverability.`);
    }
    if (mailHost && isInternalHostname(mailHost)) {
      throw new WorkspaceError("invalid_input", `Mail host "${mailHost}" uses a reserved or internal suffix and cannot be checked for public deliverability.`);
    }
  }

  const records = buildExpectedDnsRecords({
    domain,
    mailHost,
    outboundIp,
    dkimSelector,
    dkimKeys: input.dkimKeys,
  });
  const recordBy = (purpose: DeliverabilityCheck["id"]) => records.find((r) => r.purpose === purpose)!;

  const mxResult = await checkMx(domain, resolver, recordBy("mx"), mailHost, allowPrivateIps);

  let outboundIps: string[] = [];
  if (outboundIp) {
    outboundIps = [outboundIp];
  } else if (mailHost) {
    const [v4, v6] = await Promise.all([resolver.resolve4(mailHost), resolver.resolve6(mailHost)]);
    outboundIps = [...new Set([...v4, ...v6])];
  } else {
    outboundIps = mxResult.resolvedIps;
  }

  const [spfCheck, dkimCheck, dmarcResult, ptrCheck, mtaStsCheck, tlsRptCheck] = await Promise.all([
    checkSpf(domain, resolver, recordBy("spf"), mailHost ?? mxResult.primaryExchanges[0], outboundIps, allowPrivateIps),
    checkDkim(domain, resolver, records, input.dkimKeys ?? [], dkimSelector),
    checkDmarc(domain, resolver, recordBy("dmarc")),
    checkPtr(resolver, recordBy("ptr"), mailHost ?? mxResult.primaryExchanges[0], outboundIps, allowPrivateIps),
    checkMtaSts(domain, resolver, recordBy("mta_sts"), Boolean(input.checkMtaStsPolicy ?? resolver.fetchMtaStsPolicy)),
    checkTlsRpt(domain, resolver, recordBy("tls_rpt")),
  ]);

  const bimiCheck = await checkBimi(domain, resolver, dmarcResult.enforcing);
  const checks: DeliverabilityCheck[] = [
    mxResult.check,
    spfCheck,
    dkimCheck,
    dmarcResult.check,
    ptrCheck,
    mtaStsCheck,
    tlsRptCheck,
    bimiCheck,
  ];

  let score = 0;
  for (const check of checks) {
    const weight = CHECK_WEIGHTS[check.id];
    if (check.status === "pass") score += weight;
    else if (check.status === "warn") score += Math.round(weight * 0.5);
  }
  // If optional BIMI is explicitly published and malformed, deduct 5 points without exceeding 0 floor.
  if (bimiCheck.status === "fail") score = Math.max(0, score - 5);

  const hasFail = checks.some((check) => check.status === "fail");
  const hasWarn = checks.some((check) => check.status === "warn");
  const status: DeliverabilityStatus = hasFail ? "fail" : hasWarn ? "warn" : "pass";

  const warnings: string[] = [];
  for (const check of checks) {
    if (check.status === "fail") {
      warnings.push(`[${check.label}] ${check.summary}${check.remediation ? ` ${check.remediation}` : ""}`);
    } else if (check.status === "warn") {
      warnings.push(`[${check.label}] ${check.summary}`);
    }
  }

  return {
    domain,
    checkedAt: input.now ?? Date.now(),
    ...(mailHost ? { mailHost } : mxResult.primaryExchanges[0] ? { mailHost: mxResult.primaryExchanges[0] } : {}),
    domainVerified: Boolean(input.domainVerified),
    onMailServer: Boolean(input.onMailServer),
    status,
    score,
    warnings,
    checks,
    records,
  };
}
