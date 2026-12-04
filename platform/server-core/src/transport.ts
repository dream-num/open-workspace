import type { IncomingMessage } from "node:http";
import { BlockList, isIP } from "node:net";
import type { TransportChannel } from "@open-workspace/core/transport";

/*
 * Transport encryption checks (BP18; ADP-030): determines whether an HTTP request arrived over TLS directly, or was
 * forwarded as HTTPS by a reverse proxy whose peer address the deployment explicitly configured in
 * WORKSPACE_TRUSTED_PROXIES. Forwarded headers from untrusted peers are never believed.
 */

export type TransportRequest = Pick<IncomingMessage, "headers"> & { socket?: Partial<IncomingMessage["socket"]> & { encrypted?: boolean } };

export interface RequestTransport {
  encrypted: boolean;
  via: TransportChannel;
}

export const principalTransport = Symbol("principal transport");
export interface WithTransport { [principalTransport]?: RequestTransport }

/** Strips an IPv4-mapped IPv6 prefix (`::ffff:127.0.0.1` -> `127.0.0.1`) so IPv4 proxy rules match dual-stack sockets. */
function normalizePeer(address: string): { ip: string; family: "ipv4" | "ipv6"; mappedIpv4?: string } | undefined {
  const trimmed = address.trim();
  const bare = trimmed.startsWith("[") && trimmed.endsWith("]") ? trimmed.slice(1, -1) : trimmed;
  const family = isIP(bare);
  if (family === 4) return { ip: bare, family: "ipv4" };
  if (family !== 6) return undefined;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(bare);
  if (mapped && isIP(mapped[1]) === 4) return { ip: bare, family: "ipv6", mappedIpv4: mapped[1] };
  return { ip: bare, family: "ipv6" };
}

/**
 * Parses and validates WORKSPACE_TRUSTED_PROXIES entries (IPv4/IPv6 addresses or CIDR ranges) and returns a predicate
 * matching peer socket addresses. Throws on any malformed address or prefix length.
 */
export function parseTrustedProxies(entries: readonly string[]): (remoteAddress: string | undefined) => boolean {
  const normalized = entries.map((entry) => entry.trim()).filter(Boolean);
  if (!normalized.length) return () => false;
  const list = new BlockList();
  for (const entry of normalized) {
    const slash = entry.indexOf("/");
    if (slash === -1) {
      const parsed = normalizePeer(entry);
      if (!parsed) throw new Error(`WORKSPACE_TRUSTED_PROXIES entry "${entry}" is not a valid IP address or CIDR range.`);
      list.addAddress(parsed.ip, parsed.family);
      if (parsed.mappedIpv4) list.addAddress(parsed.mappedIpv4, "ipv4");
      continue;
    }
    const host = entry.slice(0, slash).trim();
    const prefixText = entry.slice(slash + 1).trim();
    const parsed = normalizePeer(host);
    if (!parsed || !/^\d+$/.test(prefixText)) {
      throw new Error(`WORKSPACE_TRUSTED_PROXIES entry "${entry}" is not a valid IP address or CIDR range.`);
    }
    const prefix = Number(prefixText);
    const max = parsed.family === "ipv4" ? 32 : 128;
    if (prefix < 0 || prefix > max) {
      throw new Error(`WORKSPACE_TRUSTED_PROXIES entry "${entry}" has an out-of-range prefix length (0-${max}).`);
    }
    list.addSubnet(parsed.ip, prefix, parsed.family);
  }
  return (remoteAddress) => {
    if (!remoteAddress) return false;
    const peer = normalizePeer(remoteAddress);
    if (!peer) return false;
    if (list.check(peer.ip, peer.family)) return true;
    return peer.mappedIpv4 ? list.check(peer.mappedIpv4, "ipv4") : false;
  };
}

/**
 * Inspects an HTTP request to determine whether it arrived over TLS directly, or over HTTPS through a trusted reverse
 * proxy. For multi-hop `X-Forwarded-Proto` values, the rightmost value is the hop the trusted proxy observed directly.
 */
export function requestTransport(request: TransportRequest | undefined, trustedProxy: (remoteAddress: string | undefined) => boolean): RequestTransport {
  if (!request) return { encrypted: false, via: "none" };
  if (Boolean((request.socket as { encrypted?: boolean } | undefined)?.encrypted)) {
    return { encrypted: true, via: "tls" };
  }
  if (!trustedProxy(request.socket?.remoteAddress)) {
    return { encrypted: false, via: "none" };
  }
  const raw = request.headers["x-forwarded-proto"];
  const text = Array.isArray(raw) ? raw.join(",") : typeof raw === "string" ? raw : "";
  const hops = text.split(",").map((part) => part.trim().toLowerCase()).filter(Boolean);
  const proto = hops.length ? hops[hops.length - 1] : "";
  return proto === "https" ? { encrypted: true, via: "trusted_proxy" } : { encrypted: false, via: "none" };
}
