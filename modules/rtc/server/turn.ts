import { createHmac } from "node:crypto";
import { BlockList, isIP } from "node:net";
import type { IceServer } from "@open-workspace/core/call";

/*
 * STUN and TURN servers for devices (R4; docs/requirements-rtc-meet.md, RTC-033). A deployment names its servers
 * (`rtc.turnUrls`) and shares one secret with its TURN servers (`rtc.turnSecret`); a device that joined a call is
 * given them with a credential made for it, which expires.
 *
 * The credential follows the REST API for access to TURN services (draft-uberti-behave-turn-rest-00, section 2.2),
 * which coturn implements as `use-auth-secret` with `static-auth-secret`, and which most TURN services take: the
 * username is the time it expires, in seconds since 1970, a colon and an id; the password is the HMAC-SHA-1 of the
 * username with the shared secret, in base64. The TURN server checks both without asking the workspace.
 *
 * - The id is the endpoint's, never the person's: nothing in a TURN server's log names who called.
 * - A credential lets a device use the relay, nothing more. Being in a call is the join grant's, checked by the
 *   workspace on every request (RTC-023); a credential that leaks opens no call.
 * - A credential is made when a device joins and again when it restarts ICE, so that a call longer than its lifetime
 *   still reaches the relay.
 */

export type IceScheme = "stun" | "stuns" | "turn" | "turns";
export interface IceAddress {
  url: string;
  scheme: IceScheme;
  host: string;
  port: number;
  /** How it is reached: UDP, TCP, or TLS over TCP. */
  transport: "udp" | "tcp" | "tls";
  /** A TURN server relays media; a STUN server only says what address a device is seen at. */
  relay: boolean;
}

export interface IceRelaySummary {
  total: number;
  stunCount: number;
  relayCount: number;
  hasUdpRelay: boolean;
  hasTcpRelay: boolean;
  hasTlsRelay: boolean;
  hasTls443Relay: boolean;
}

const URL_PATTERN = /^(stun|stuns|turn|turns):(\[[0-9a-f:.]+\]|[a-z0-9.-]+)(?::(\d{1,5}))?(?:\?transport=(udp|tcp))?$/i;
const BLOCKED_METADATA_HOSTS = new Set(["metadata.google.internal", "metadata.goog", "metadata.azure.com", "instance-data", "instance-data.ec2.internal"]);

const buildBlockList = (entries: [string, number, "ipv4" | "ipv6"][]) => {
  const list = new BlockList();
  for (const [network, prefix, family] of entries) list.addSubnet(network, prefix, family);
  return list;
};

const LOOPBACK_RANGES = buildBlockList([
  ["127.0.0.0", 8, "ipv4"],
  ["::1", 128, "ipv6"],
]);

/** Unspecified, link-local, cloud-metadata (IPv4 & IPv6 AWS IMDS), and multicast ranges. */
const BLOCKED_RELAY_RANGES = buildBlockList([
  ["0.0.0.0", 8, "ipv4"],
  ["169.254.0.0", 16, "ipv4"],
  ["100.100.100.200", 32, "ipv4"],
  ["224.0.0.0", 4, "ipv4"],
  ["::", 128, "ipv6"],
  ["fe80::", 10, "ipv6"],
  ["ff00::", 8, "ipv6"],
  ["fd00:ec2::254", 128, "ipv6"],
]);

/** Parses any canonical, compressed, or mixed IPv6 address into 16 bytes (mirroring server-core webhooks). */
function ipv6Bytes(address: string): number[] | undefined {
  let text = address.split("%")[0];
  const dotted = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(text);
  if (dotted) {
    const octets = dotted.slice(1).map(Number);
    if (octets.some((octet) => octet < 0 || octet > 255)) return undefined;
    const [a, b, c, d] = octets;
    text = `${text.slice(0, dotted.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return undefined;
  const groupsOf = (part: string | undefined) => (part ? part.split(":") : []);
  const head = groupsOf(halves[0]);
  const tail = halves.length === 2 ? groupsOf(halves[1]) : undefined;
  const groups = tail === undefined
    ? head
    : [...head, ...Array(Math.max(0, 8 - head.length - tail.length)).fill("0"), ...tail];
  if (groups.length !== 8) return undefined;
  const bytes: number[] = [];
  for (const group of groups) {
    if (!/^[0-9a-f]{1,4}$/i.test(group)) return undefined;
    const value = parseInt(group, 16);
    bytes.push(value >> 8, value & 0xff);
  }
  return bytes;
}

/** Extracts an embedded IPv4 address from IPv4-mapped (`::ffff:0:0/96`), IPv4-compatible (`::/96` except `::`/`::1`), or NAT64 (`64:ff9b::/96`). */
function embeddedIpv4(address: string): string | undefined {
  const bytes = ipv6Bytes(address);
  if (!bytes) return undefined;
  const zero = (from: number, to: number) => bytes.slice(from, to).every((value) => value === 0);
  const mapped = zero(0, 10) && bytes[10] === 0xff && bytes[11] === 0xff;
  const nat64 = bytes[0] === 0 && bytes[1] === 0x64 && bytes[2] === 0xff && bytes[3] === 0x9b && zero(4, 12);
  const compatible = zero(0, 12) && !(bytes[12] === 0 && bytes[13] === 0 && bytes[14] === 0 && bytes[15] <= 1);
  return mapped || nat64 || compatible ? bytes.slice(12).join(".") : undefined;
}

export interface RelaySafetyOptions {
  /** Permits loopback targets (`127.0.0.0/8`, `::1`, `localhost`) for tests; defaults to `false`. */
  allowLoopback?: boolean;
}

/** Rejects unspecified, link-local, cloud-metadata, multicast, and (by default) loopback IPs, including IPv6 embedded IPv4 encodings. */
export function isBlockedRelayIp(ip: string, options: RelaySafetyOptions = {}): boolean {
  const normalized = ip.trim().replace(/^\[|\]$/g, "").split("%")[0];
  const version = isIP(normalized);
  if (version === 0) return true;
  if (version === 6) {
    const embedded = embeddedIpv4(normalized);
    if (embedded) return isBlockedRelayIp(embedded, options);
  }
  const family = version === 6 ? "ipv6" : "ipv4";
  if (BLOCKED_RELAY_RANGES.check(normalized, family)) return true;
  if (!options.allowLoopback && LOOPBACK_RANGES.check(normalized, family)) return true;
  return false;
}

/** Rejects non-STUN/TURN URLs and known metadata, link-local, multicast, unspecified, or (by default) loopback host targets. */
export function iceUrlSafetyProblem(url: string, options: RelaySafetyOptions = {}): string | undefined {
  const parsed = parseIceUrl(url);
  if (!parsed) return "Use a valid RFC 7064/7065 STUN or TURN URL (stun:, stuns:, turn:, or turns:).";
  const host = parsed.host.toLowerCase().replace(/\.+$/, "");
  if (!host || BLOCKED_METADATA_HOSTS.has(host)) {
    return "Relay addresses cannot target link-local, cloud metadata, or unspecified addresses.";
  }
  if (!options.allowLoopback && (host === "localhost" || host.endsWith(".localhost"))) {
    return "Relay addresses cannot target loopback hosts.";
  }
  if (isIP(host) !== 0 && isBlockedRelayIp(host, options)) {
    return "Relay addresses cannot target link-local, cloud metadata, unspecified, or loopback addresses.";
  }
  return undefined;
}

/** Summarizes configured STUN and TURN transports, including whether a TLS/443 firewall relay is present. */
export function summarizeIceUrls(urls: string[]): IceRelaySummary {
  const parsed = urls.map(parseIceUrl).filter((address): address is IceAddress => !!address);
  const relays = parsed.filter((address) => address.relay);
  return {
    total: parsed.length,
    stunCount: parsed.length - relays.length,
    relayCount: relays.length,
    hasUdpRelay: relays.some((address) => address.transport === "udp"),
    hasTcpRelay: relays.some((address) => address.transport === "tcp"),
    hasTlsRelay: relays.some((address) => address.transport === "tls"),
    hasTls443Relay: relays.some((address) => address.transport === "tls" && address.port === 443),
  };
}

/** An address of `rtc.turnUrls` as RFC 7064 and RFC 7065 write it, or nothing when it is not one. */
export function parseIceUrl(url: string): IceAddress | undefined {
  const found = URL_PATTERN.exec(url.trim());
  if (!found) return undefined;
  const scheme = found[1].toLowerCase() as IceScheme, secure = scheme.endsWith("s");
  const port = found[3] ? Number(found[3]) : secure ? 5349 : 3478;
  if (port < 1 || port > 65535) return undefined;
  // A STUN address takes no transport, and a secure one is TLS over TCP whatever it says.
  if (scheme.startsWith("stun") && found[4]) return undefined;
  const transport = secure ? "tls" : (found[4]?.toLowerCase() as "udp" | "tcp" | undefined) ?? "udp";
  if (secure && found[4]?.toLowerCase() === "udp") return undefined;
  return { url: url.trim(), scheme, host: found[2].replace(/^\[|\]$/g, ""), port, transport, relay: scheme.startsWith("turn") };
}

/** The username and the password of the TURN REST scheme, valid until `expires` (seconds since 1970). */
export function turnCredential(secret: string, id: string, expires: number) {
  const username = `${expires}:${id}`;
  return { username, credential: createHmac("sha1", secret).update(username).digest("base64") };
}

/**
 * The servers a device is given: the STUN addresses as they are, and the TURN addresses with a credential for this
 * endpoint that expires `seconds` from `now`. Without the secret a TURN server cannot be used, and none is given.
 */
export function iceServersFor(urls: string[], secret: string | undefined, endpoint: string, now: number, seconds: number): IceServer[] {
  const addresses = urls.map(parseIceUrl).filter((address): address is IceAddress => !!address);
  const stun = addresses.filter((address) => !address.relay).map((address) => address.url);
  const turn = addresses.filter((address) => address.relay).map((address) => address.url);
  const servers: IceServer[] = [];
  if (stun.length) servers.push({ urls: stun });
  if (turn.length && secret) servers.push({ urls: turn, ...turnCredential(secret, endpoint, Math.floor(now / 1000) + seconds) });
  return servers;
}
