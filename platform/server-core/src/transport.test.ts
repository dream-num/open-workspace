import assert from "node:assert/strict";
import type { IncomingMessage } from "node:http";
import { test } from "node:test";
import { BoundedRateLimiter, clientIpAddress, expectedOrigin, isAllowedOrigin, parseTrustedProxies, requestTransport } from "./transport.ts";

const req = (options: { encrypted?: boolean; remoteAddress?: string; proto?: string | string[] }): IncomingMessage =>
  ({
    socket: { encrypted: options.encrypted, remoteAddress: options.remoteAddress },
    headers: options.proto === undefined ? {} : { "x-forwarded-proto": options.proto },
  }) as unknown as IncomingMessage;

test("parseTrustedProxies matches exact IPv4, IPv6, CIDR and IPv4-mapped IPv6 peers", () => {
  const isTrusted = parseTrustedProxies(["127.0.0.1", "10.0.0.0/8", "::1", "fc00::/7"]);
  assert.equal(isTrusted("127.0.0.1"), true);
  assert.equal(isTrusted("::ffff:127.0.0.1"), true);
  assert.equal(isTrusted("10.20.30.40"), true);
  assert.equal(isTrusted("::ffff:10.20.30.40"), true);
  assert.equal(isTrusted("::1"), true);
  assert.equal(isTrusted("fd12:3456::1"), true);
  assert.equal(isTrusted("203.0.113.5"), false);
  assert.equal(isTrusted("192.168.1.1"), false);
  assert.equal(isTrusted(undefined), false);
});

test("parseTrustedProxies rejects malformed addresses and prefix lengths", () => {
  assert.throws(() => parseTrustedProxies(["not-an-ip"]), /WORKSPACE_TRUSTED_PROXIES/);
  assert.throws(() => parseTrustedProxies(["10.0.0.0/33"]), /out-of-range/);
  assert.throws(() => parseTrustedProxies(["10.0.0.0/abc"]), /not a valid IP/);
});

test("requestTransport honors direct TLS, trusted proxies, and ignores untrusted forwarded headers", () => {
  const none = parseTrustedProxies([]);
  assert.deepEqual(requestTransport(req({ encrypted: true, remoteAddress: "203.0.113.9" }), none), { encrypted: true, via: "tls" });
  assert.deepEqual(requestTransport(req({ remoteAddress: "127.0.0.1", proto: "https" }), none), { encrypted: false, via: "none" });

  const trusted = parseTrustedProxies(["10.0.0.1"]);
  assert.deepEqual(requestTransport(req({ remoteAddress: "10.0.0.1", proto: "https" }), trusted), { encrypted: true, via: "trusted_proxy" });
  assert.deepEqual(requestTransport(req({ remoteAddress: "::ffff:10.0.0.1", proto: "HTTPS" }), trusted), { encrypted: true, via: "trusted_proxy" });
  assert.deepEqual(requestTransport(req({ remoteAddress: "10.0.0.1", proto: "http" }), trusted), { encrypted: false, via: "none" });
  // Client forged "https" over plain HTTP to a proxy that appended "http": rightmost hop wins.
  assert.deepEqual(requestTransport(req({ remoteAddress: "10.0.0.1", proto: "https, http" }), trusted), { encrypted: false, via: "none" });
  assert.deepEqual(requestTransport(req({ remoteAddress: "10.0.0.1", proto: "http, https" }), trusted), { encrypted: true, via: "trusted_proxy" });
  // Untrusted peer sending x-forwarded-proto: https is never believed.
  assert.deepEqual(requestTransport(req({ remoteAddress: "203.0.113.9", proto: "https" }), trusted), { encrypted: false, via: "none" });
});

test("clientIpAddress, expectedOrigin, isAllowedOrigin and BoundedRateLimiter enforce proxy trust and memory bounds (S3-L4)", () => {
  const trusted = parseTrustedProxies(["10.0.0.1"]);
  // Untrusted peer cannot spoof X-Forwarded-For
  assert.equal(clientIpAddress({
    socket: { remoteAddress: "::ffff:203.0.113.5" },
    headers: { "x-forwarded-for": "198.51.100.99" },
  }, trusted), "203.0.113.5");
  // Trusted proxy: rightmost non-trusted hop wins
  assert.equal(clientIpAddress({
    socket: { remoteAddress: "::ffff:10.0.0.1" },
    headers: { "x-forwarded-for": "1.2.3.4, 198.51.100.7, 10.0.0.1" },
  }, trusted), "198.51.100.7");

  // Origin verification uses configured URL or trusted-proxy-aware Host without believing X-Forwarded-Host
  const httpReq = {
    socket: { remoteAddress: "10.0.0.1" },
    headers: { host: "ws.example.com", "x-forwarded-proto": "https", "x-forwarded-host": "evil.example", origin: "https://ws.example.com" },
  };
  assert.equal(expectedOrigin(undefined, httpReq, trusted), "https://ws.example.com");
  assert.equal(isAllowedOrigin(httpReq, undefined, trusted), true);
  assert.equal(isAllowedOrigin({ ...httpReq, headers: { ...httpReq.headers, origin: "https://evil.example" } }, undefined, trusted), false);
  assert.equal(isAllowedOrigin({ ...httpReq, headers: { ...httpReq.headers, origin: "null" } }, "https://ws.example.com", trusted), false);
  assert.equal(isAllowedOrigin({ ...httpReq, headers: { ...httpReq.headers, origin: "file:///etc/passwd" } }, "https://ws.example.com", trusted), false);
  assert.equal(isAllowedOrigin({ ...httpReq, headers: { ...httpReq.headers, origin: "data:text/html,hi" } }, "https://ws.example.com", trusted), false);
  assert.equal(isAllowedOrigin({ ...httpReq, headers: { ...httpReq.headers, origin: "https://ws.example.com" } }, "file:///etc/passwd", trusted), true);
  assert.equal(isAllowedOrigin({ socket: { remoteAddress: "127.0.0.1" }, headers: { host: "bad host/path", origin: "http://bad" } }, undefined, trusted), false);

  // BoundedRateLimiter enforces atomic multi-key limits and caps memory to maxBuckets
  const limiter = new BoundedRateLimiter({ maxBuckets: 3, windowMs: 60_000, sweepCooldownMs: 60_000 });
  assert.equal(limiter.checkMany([{ key: "a", limit: 2 }, { key: "b", limit: 1 }], 1_000).allowed, true);
  const blocked = limiter.checkMany([{ key: "a", limit: 2 }, { key: "b", limit: 1 }], 1_500);
  assert.equal(blocked.allowed, false);
  // Bucket "a" must NOT have been incremented when "b" failed
  assert.equal(limiter.check("a", 2, 2_000).allowed, true);
  for (let i = 0; i < 10; i++) limiter.check(`k${i}`, 5, 3_000);
  assert.ok(limiter.size <= 3, `expected <= 3 LRU buckets, got ${limiter.size}`);
});
