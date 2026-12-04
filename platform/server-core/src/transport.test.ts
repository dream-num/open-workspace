import assert from "node:assert/strict";
import type { IncomingMessage } from "node:http";
import { test } from "node:test";
import { parseTrustedProxies, requestTransport } from "./transport.ts";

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
