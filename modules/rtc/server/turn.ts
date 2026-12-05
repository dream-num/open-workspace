import { createHmac } from "node:crypto";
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

function unwrapMappedIpv4(ip: string): string {
  const lower = ip.toLowerCase();
  return lower.startsWith("::ffff:") ? lower.slice(7) : lower;
}

/** Rejects link-local, cloud-metadata, and unspecified IP addresses to prevent SSRF via TURN probes. */
export function isBlockedRelayIp(ip: string): boolean {
  const normalized = unwrapMappedIpv4(ip.trim());
  if (!normalized) return true;
  if (normalized === "0.0.0.0" || normalized === "::" || normalized === "0:0:0:0:0:0:0:0") return true;
  if (/^0\./.test(normalized)) return true;
  // IPv4 link-local / cloud metadata (169.254.0.0/16) and Alibaba Cloud metadata (100.100.100.200).
  if (/^169\.254\./.test(normalized) || normalized === "100.100.100.200") return true;
  // IPv6 link-local (fe80::/10: fe80..febf) and unspecified.
  if (/^fe[89ab][0-9a-f]:/i.test(normalized)) return true;
  return false;
}

/** Rejects non-STUN/TURN URLs and known metadata, link-local, or unspecified host targets. */
export function iceUrlSafetyProblem(url: string): string | undefined {
  const parsed = parseIceUrl(url);
  if (!parsed) return "Use a valid RFC 7064/7065 STUN or TURN URL (stun:, stuns:, turn:, or turns:).";
  const host = parsed.host.toLowerCase().replace(/\.+$/, "");
  if (!host || BLOCKED_METADATA_HOSTS.has(host) || isBlockedRelayIp(host)) {
    return "Relay addresses cannot target link-local, cloud metadata, or unspecified addresses.";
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
