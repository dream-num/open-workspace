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
  const peer = stripMappedIpv6(request.socket?.remoteAddress ?? "127.0.0.1");
  if (!trustedProxy(peer)) return peer || "unknown";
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
