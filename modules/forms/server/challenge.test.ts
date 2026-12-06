import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { parseTrustedProxies } from "@open-workspace/server-core/transport";
import {
  extractClientIp,
  FormsPublicRateLimiter,
  generateLocalChallenge,
  hashClientIp,
  verifyChallengeToken,
} from "./challenge.ts";

test("extractClientIp never defaults missing remoteAddress to trusted loopback 127.0.0.1", () => {
  const trustLoopback = parseTrustedProxies(["127.0.0.1/32"]);
  // Missing socket.remoteAddress must NEVER spoof 127.0.0.1 and trust X-Forwarded-For!
  const missingPeer = extractClientIp(
    { headers: { "x-forwarded-for": "203.0.113.42" }, socket: { remoteAddress: undefined } },
    trustLoopback,
  );
  assert.equal(missingPeer, "unknown");

  // Untrusted peer cannot spoof X-Forwarded-For either.
  const untrusted = extractClientIp(
    { headers: { "x-forwarded-for": "198.51.100.7" }, socket: { remoteAddress: "10.0.0.5" } },
    trustLoopback,
  );
  assert.equal(untrusted, "10.0.0.5");

  // Trusted loopback proxy extracts rightmost untrusted hop cleanly.
  const trusted = extractClientIp(
    { headers: { "x-forwarded-for": "198.51.100.7, 127.0.0.1" }, socket: { remoteAddress: "::ffff:127.0.0.1" } },
    trustLoopback,
  );
  assert.equal(trusted, "198.51.100.7");
});

test("verifyChallengeToken enforces HMAC-SHA256 signature integrity with timingSafeEqual", () => {
  const key = randomBytes(32);
  const clientHash = hashClientIp(key, "198.51.100.9");
  const now = 1_796_520_000_000;
  const generated = generateLocalChallenge(key, "default", "form-1", clientHash, now);

  assert.equal(
    verifyChallengeToken(key, "default", "form-1", clientHash, generated.payload.expiresAt, {
      nonce: generated.payload.nonce,
      token: generated.payload.token,
      answer: generated.expectedAnswer,
    }),
    true,
  );

  // Forged token fails even with the right math answer!
  assert.equal(
    verifyChallengeToken(key, "default", "form-1", clientHash, generated.payload.expiresAt, {
      nonce: generated.payload.nonce,
      token: "forged-token-value",
      answer: generated.expectedAnswer,
    }),
    false,
  );

  // Different client IP hash fails!
  assert.equal(
    verifyChallengeToken(key, "default", "form-1", hashClientIp(key, "198.51.100.10"), generated.payload.expiresAt, {
      nonce: generated.payload.nonce,
      token: generated.payload.token,
      answer: generated.expectedAnswer,
    }),
    false,
  );
});

test("FormsPublicRateLimiter enforces atomic multi-bucket limits and bounded LRU eviction", () => {
  const limiter = new FormsPublicRateLimiter(4, 60_000);
  const t0 = 1_000_000;

  assert.equal(limiter.checkTwo("ip:1", 2, "form:1", 3, t0).allowed, true);
  assert.equal(limiter.checkTwo("ip:1", 2, "form:1", 3, t0 + 100).allowed, true);
  // 3rd hit on ip:1 refused WITHOUT incrementing form:1!
  const blocked = limiter.checkTwo("ip:1", 2, "form:1", 3, t0 + 200);
  assert.equal(blocked.allowed, false);
  assert.equal(limiter.count("form:1", t0 + 200), 2);

  // Bounded LRU maxBuckets cap prevents unbounded OOM growth under random-IP floods.
  for (let i = 0; i < 50; i++) {
    limiter.checkTwo(`flood:${i}`, 5, "form:flood", 100, t0 + 300 + i);
  }
  assert.ok(limiter.size <= 4, `expected bounded size <= 4, got ${limiter.size}`);
});
