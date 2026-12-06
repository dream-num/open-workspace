import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { isIP } from "node:net";
import type { PublicChallengePayload, PublicChallengeSubmission } from "@open-workspace/forms-contracts";

/*
 * Local public-form abuse protection (BP56 C.3):
 * - Trusted-proxy-aware client IP extraction (never believes spoofed X-Forwarded-For from untrusted peers)
 * - Stateless HMAC-SHA256 signed + nonce-backed single-use arithmetic challenge (ZERO external CAPTCHA service)
 */

const CHALLENGE_TTL_MS = 10 * 60 * 1000;
const DEFAULT_MAX_RATE_LIMIT_BUCKETS = 10_000;
const DEFAULT_RATE_WINDOW_MS = 60_000;
const DEFAULT_SWEEP_COOLDOWN_MS = 5_000;

/**
 * Bounded LRU sliding-window rate limiter for public form endpoints.
 * Mirrors `WebhookRateLimiter` with atomic multi-key check-and-record, periodic expiry sweeps,
 * and oldest-bucket eviction to stay O(1) in memory under random-IP floods.
 */
export class FormsPublicRateLimiter {
  private readonly buckets = new Map<string, number[]>();
  private lastSweep = 0;
  private readonly windowMs: number;
  private readonly sweepCooldownMs: number;
  private readonly maxBuckets: number;

  constructor(maxBuckets = DEFAULT_MAX_RATE_LIMIT_BUCKETS, windowMs = DEFAULT_RATE_WINDOW_MS) {
    this.maxBuckets = Math.max(1, maxBuckets);
    this.windowMs = Math.max(1_000, windowMs);
    this.sweepCooldownMs = DEFAULT_SWEEP_COOLDOWN_MS;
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

  count(key: string, nowMs: number): number {
    const cutoff = nowMs - this.windowMs;
    const existing = this.buckets.get(key);
    if (!existing) return 0;
    const fresh = existing.filter((t) => t > cutoff);
    if (fresh.length !== existing.length) {
      if (fresh.length) this.buckets.set(key, fresh);
      else this.buckets.delete(key);
    }
    return fresh.length;
  }

  /** Atomically checks a single bucket and records the hit if under limit. */
  check(
    key: string,
    limit: number,
    nowMs: number,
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

  /** Atomically checks two buckets (e.g. per-IP and per-form) and records the hit only if BOTH are under limit. */
  checkTwo(
    keyA: string,
    limitA: number,
    keyB: string,
    limitB: number,
    nowMs: number,
  ): { allowed: true; countA: number; countB: number } | { allowed: false; bucket: "a" | "b"; retryAfterSeconds: number } {
    const cutoff = nowMs - this.windowMs;
    this.maybeSweep(cutoff, nowMs);
    const activeA = this.activeFor(keyA, cutoff);
    const activeB = this.activeFor(keyB, cutoff);
    if (activeA.length >= limitA) {
      this.putLru(keyA, activeA);
      const oldest = activeA[0] ?? nowMs;
      return { allowed: false, bucket: "a", retryAfterSeconds: Math.max(1, Math.ceil((oldest + this.windowMs - nowMs) / 1000)) };
    }
    if (activeB.length >= limitB) {
      this.putLru(keyB, activeB);
      const oldest = activeB[0] ?? nowMs;
      return { allowed: false, bucket: "b", retryAfterSeconds: Math.max(1, Math.ceil((oldest + this.windowMs - nowMs) / 1000)) };
    }
    activeA.push(nowMs);
    activeB.push(nowMs);
    this.putLru(keyA, activeA);
    this.putLru(keyB, activeB);
    return { allowed: true, countA: activeA.length, countB: activeB.length };
  }
}

function stripMappedIpv6(raw: string): string {
  const trimmed = raw.trim();
  const bare = trimmed.startsWith("[") && trimmed.endsWith("]") ? trimmed.slice(1, -1) : trimmed;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(bare);
  return mapped ? mapped[1] : bare;
}

/**
 * Extracts the real client IP respecting `trustedProxy`:
 * - Only parses `X-Forwarded-For` when the immediate socket peer matches `WORKSPACE_TRUSTED_PROXIES`.
 * - Walks right-to-left skipping trusted proxies and takes the first untrusted client IP.
 */
export function extractClientIp(
  request: Pick<IncomingMessage, "headers"> & { socket?: { remoteAddress?: string } },
  trustedProxy: (remoteAddress: string | undefined) => boolean,
): string {
  const peer = stripMappedIpv6(request.socket?.remoteAddress ?? "");
  if (!peer || !trustedProxy(peer)) return peer || "unknown";
  const raw = request.headers["x-forwarded-for"];
  const text = Array.isArray(raw) ? raw.join(",") : typeof raw === "string" ? raw : "";
  const hops = text.split(",").map((part) => stripMappedIpv6(part)).filter((ip) => isIP(ip) !== 0);
  for (let i = hops.length - 1; i >= 0; i--) {
    if (!trustedProxy(hops[i])) return hops[i];
  }
  return hops[0] ?? peer ?? "unknown";
}

/** Hashes the client IP with a server key so raw visitor IP addresses are never stored in the database. */
export function hashClientIp(signingKey: Buffer, ip: string): string {
  return createHmac("sha256", signingKey).update(`forms.client-ip.v1:${ip}`).digest("hex").slice(0, 32);
}

/** Deterministic local arithmetic challenge signed with HMAC-SHA256 (no third-party CAPTCHA required). */
export function generateLocalChallenge(
  signingKey: Buffer,
  workspaceId: string,
  formId: string,
  clientHash: string,
  now: number,
): { payload: PublicChallengePayload; expectedAnswer: string } {
  const nonce = randomBytes(16).toString("hex");
  const a = randomInt(3, 19);
  const b = randomInt(2, 15);
  const expectedAnswer = String(a + b);
  const expiresAt = now + CHALLENGE_TTL_MS;
  const prompt = `To confirm you are submitting this form directly, what is ${a} + ${b}?`;
  const answerHash = createHash("sha256").update(expectedAnswer).digest("hex");
  const mac = createHmac("sha256", signingKey)
    .update(`forms.challenge.v1:${workspaceId}:${formId}:${nonce}:${clientHash}:${expiresAt}:${answerHash}`)
    .digest("base64url");
  return {
    payload: { nonce, prompt, token: mac, expiresAt },
    expectedAnswer,
  };
}

/** Verifies the HMAC signature on a submitted local challenge before single-use DB nonce consumption. */
export function verifyChallengeToken(
  signingKey: Buffer,
  workspaceId: string,
  formId: string,
  clientHash: string,
  expiresAt: number,
  submission: PublicChallengeSubmission,
): boolean {
  const answerHash = createHash("sha256").update(submission.answer.trim()).digest("hex");
  const expected = createHmac("sha256", signingKey)
    .update(`forms.challenge.v1:${workspaceId}:${formId}:${submission.nonce}:${clientHash}:${expiresAt}:${answerHash}`)
    .digest("base64url");
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(submission.token, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}
