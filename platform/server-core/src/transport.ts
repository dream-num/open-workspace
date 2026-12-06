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

/**
 * Extracts the real client IP address from an incoming HTTP request, honoring `X-Forwarded-For`
 * ONLY when the immediate TCP peer belongs to `WORKSPACE_TRUSTED_PROXIES` (walking from the rightmost
 * hop so spoofed client-supplied entries on the left are ignored).
 */
export function clientIpAddress(
  request: TransportRequest | undefined,
  trustedProxy: (remoteAddress: string | undefined) => boolean,
): string {
  const peer = normalizePeer(request?.socket?.remoteAddress ?? "");
  const peerIp = peer?.mappedIpv4 ?? peer?.ip;
  if (!peerIp) return "unknown";
  if (!trustedProxy(peerIp)) return peerIp;
  const raw = request?.headers["x-forwarded-for"];
  const text = Array.isArray(raw) ? raw.join(",") : typeof raw === "string" ? raw : "";
  const hops = text
    .split(",")
    .map((part) => normalizePeer(part))
    .map((parsed) => parsed?.mappedIpv4 ?? parsed?.ip)
    .filter((ip): ip is string => Boolean(ip));
  for (let i = hops.length - 1; i >= 0; i--) {
    if (!trustedProxy(hops[i])) return hops[i];
  }
  return hops[0] ?? peerIp;
}

/**
 * Computes the expected workspace origin for CSRF and WebSocket `Origin` verification (S3-H2, S3-L4):
 * uses configured `configUrl` when valid; otherwise derives `<scheme>://<Host>` using trusted-proxy-aware
 * `requestTransport` without trusting spoofed `X-Forwarded-Host`, rejecting malformed `Host` headers.
 */
export function expectedOrigin(
  configUrl: string | undefined,
  request: TransportRequest | undefined,
  trustedProxy: (remoteAddress: string | undefined) => boolean,
): string | undefined {
  if (configUrl && URL.canParse(configUrl)) {
    const parsed = new URL(configUrl);
    if (["http:", "https:"].includes(parsed.protocol) && !parsed.username && !parsed.password) {
      return parsed.origin;
    }
  }
  const rawHost = request?.headers.host;
  const host = Array.isArray(rawHost) ? rawHost[0] : rawHost;
  if (!host || /[\s/@?#]/.test(host)) return undefined;
  const scheme = requestTransport(request, trustedProxy).encrypted ? "https:" : "http:";
  const derived = URL.parse(`${scheme}//${host}`);
  return derived && !derived.username && !derived.password ? derived.origin : undefined;
}

/**
 * Validates an incoming `Origin` header against the expected workspace origin (S3-H2, S3-L4).
 * When `origin` is absent (non-browser HTTP/WS clients), returns `!options.requireOrigin` (default `true`).
 * When `options.strictConfigured` is true and `configUrl` is configured (e.g. accounts mode), only that
 * configured origin is accepted.
 */
export function isAllowedOrigin(
  request: TransportRequest | undefined,
  configUrl: string | undefined,
  trustedProxy: (remoteAddress: string | undefined) => boolean,
  options: { requireOrigin?: boolean; strictConfigured?: boolean } = {},
): boolean {
  const rawOrigin = request?.headers.origin;
  const origin = Array.isArray(rawOrigin) ? rawOrigin[0] : rawOrigin;
  if (!origin) return !options.requireOrigin;
  if (!URL.canParse(origin)) return false;
  const parsedOrigin = new URL(origin).origin;
  if (parsedOrigin === "null") return false;
  const configured = configUrl ? expectedOrigin(configUrl, undefined, trustedProxy) : undefined;
  if (configured) {
    return parsedOrigin === configured;
  }
  if (options.strictConfigured) return false;
  const derived = expectedOrigin(undefined, request, trustedProxy);
  return Boolean(derived && parsedOrigin === derived);
}

/**
 * Bounded-LRU sliding-window rate limiter shared across unauthenticated public HTTP routes (Part S.3).
 * Stays O(1) in memory under random-IP / random-key floods via periodic expiry sweeps and oldest-bucket eviction.
 */
export class BoundedRateLimiter {
  private readonly buckets = new Map<string, number[]>();
  private lastSweep = 0;
  private readonly windowMs: number;
  private readonly sweepCooldownMs: number;
  private readonly maxBuckets: number;

  constructor(options: { maxBuckets?: number; windowMs?: number; sweepCooldownMs?: number } = {}) {
    this.maxBuckets = Math.max(1, options.maxBuckets ?? 10_000);
    this.windowMs = Math.max(1_000, options.windowMs ?? 60_000);
    this.sweepCooldownMs = Math.max(500, options.sweepCooldownMs ?? 5_000);
  }

  get size(): number {
    return this.buckets.size;
  }

  private sweep(cutoff: number, nowMs: number): void {
    this.lastSweep = nowMs;
    for (const [key, stamps] of this.buckets) {
      const fresh = stamps.filter((t) => t > cutoff);
      if (fresh.length) this.buckets.set(key, fresh);
      else this.buckets.delete(key);
    }
  }

  private maybeSweep(cutoff: number, nowMs: number): void {
    if (
      nowMs - this.lastSweep > this.windowMs
      || (this.buckets.size >= this.maxBuckets && nowMs - this.lastSweep >= this.sweepCooldownMs)
    ) {
      this.sweep(cutoff, nowMs);
    }
  }

  private activeFor(key: string, cutoff: number): number[] {
    const existing = this.buckets.get(key);
    return existing ? existing.filter((t) => t > cutoff) : [];
  }

  private putLru(key: string, stamps: number[]): void {
    if (this.buckets.has(key)) {
      this.buckets.delete(key);
    } else {
      while (this.buckets.size >= this.maxBuckets) {
        const oldestKey = this.buckets.keys().next().value;
        if (oldestKey === undefined) break;
        this.buckets.delete(oldestKey);
      }
    }
    this.buckets.set(key, stamps);
  }

  /** Atomically checks one bucket and records the hit if under limit. */
  check(
    key: string,
    limit: number,
    nowMs = Date.now(),
  ): { allowed: true; count: number } | { allowed: false; retryAfterSeconds: number } {
    const cutoff = nowMs - this.windowMs;
    this.maybeSweep(cutoff, nowMs);
    const active = this.activeFor(key, cutoff);
    if (active.length >= limit) {
      this.putLru(key, active);
      const oldest = active[0] ?? nowMs;
      return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil((oldest + this.windowMs - nowMs) / 1000)) };
    }
    active.push(nowMs);
    this.putLru(key, active);
    return { allowed: true, count: active.length };
  }

  /** Atomically checks multiple buckets (e.g., per-IP + per-schedule) and records ALL hits only if every bucket passes. */
  checkMany(
    checks: readonly { key: string; limit: number }[],
    nowMs = Date.now(),
  ): { allowed: true } | { allowed: false; failedKey: string; retryAfterSeconds: number } {
    const cutoff = nowMs - this.windowMs;
    this.maybeSweep(cutoff, nowMs);
    const actives: { key: string; active: number[] }[] = [];
    for (const item of checks) {
      const active = this.activeFor(item.key, cutoff);
      if (active.length >= item.limit) {
        this.putLru(item.key, active);
        const oldest = active[0] ?? nowMs;
        return {
          allowed: false,
          failedKey: item.key,
          retryAfterSeconds: Math.max(1, Math.ceil((oldest + this.windowMs - nowMs) / 1000)),
        };
      }
      actives.push({ key: item.key, active });
    }
    for (const { key, active } of actives) {
      active.push(nowMs);
      this.putLru(key, active);
    }
    return { allowed: true };
  }
}
