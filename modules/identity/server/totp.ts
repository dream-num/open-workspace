import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

/*
 * The second step for a password (ACC-003): a one-time code from an authenticator app (TOTP, RFC 6238), and
 * recovery codes for when the app is lost. The parameters are the ones every authenticator app reads without being
 * told: HMAC-SHA-1, six digits, 30 seconds. A code is good for its step and one step either side, for clocks that
 * differ, and once: the last step used is kept, so a code seen over someone's shoulder is spent.
 */

export const STEP_SECONDS = 30;
const DIGITS = 6;
const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export function base32(bytes: Buffer): string {
  let bits = 0;
  let value = 0;
  let text = "";
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      text += ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) text += ALPHABET[(value << (5 - bits)) & 31];
  return text;
}

export function fromBase32(text: string): Buffer {
  const clean = text.toUpperCase().replace(/[\s=-]/g, "");
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];
  for (const character of clean) {
    const index = ALPHABET.indexOf(character);
    if (index < 0) throw new Error("Not base32.");
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

/** A new secret: 20 random bytes, as RFC 4226 recommends for HMAC-SHA-1, in base32. */
export const newSecret = () => base32(randomBytes(20));

/** The code of a time step. */
export function codeAt(secret: string, step: number): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const digest = createHmac("sha1", fromBase32(secret)).update(counter).digest();
  const offset = digest[digest.length - 1] & 15;
  const number = (digest.readUInt32BE(offset) & 0x7fffffff) % 10 ** DIGITS;
  return String(number).padStart(DIGITS, "0");
}

export const stepAt = (now: number) => Math.floor(now / 1000 / STEP_SECONDS);

/**
 * The step a code belongs to, when it is good now and newer than `lastStep`; `undefined` otherwise. Every candidate
 * is compared, in constant time.
 */
export function matchingStep(secret: string, code: string, now: number, lastStep: number): number | undefined {
  const given = Buffer.from(code.replace(/\s/g, "").padEnd(DIGITS, "x").slice(0, DIGITS));
  let found: number | undefined;
  for (const step of [stepAt(now) - 1, stepAt(now), stepAt(now) + 1]) {
    if (timingSafeEqual(Buffer.from(codeAt(secret, step)), given) && step > lastStep) found = step;
  }
  return /^\d{6}$/.test(code.replace(/\s/g, "")) ? found : undefined;
}

/** The address an authenticator app opens or reads from a QR code (Google Authenticator's key URI format). */
export function keyUri(secret: string, account: string, issuer = "Open Workspace") {
  const label = encodeURIComponent(`${issuer}:${account}`);
  return `otpauth://totp/${label}?${new URLSearchParams({ secret, issuer, algorithm: "SHA1", digits: String(DIGITS), period: String(STEP_SECONDS) })}`;
}

/** Ten recovery codes of 80 bits each, written in four groups of four, as people type them. */
export function newRecoveryCodes(count = 10): string[] {
  return Array.from({ length: count }, () => base32(randomBytes(10)).toLowerCase().match(/.{4}/g)!.join("-"));
}
/** A recovery code is long and random, so a fast hash keeps it well: there is nothing to guess that a slow one would guard. */
export const recoveryHash = (code: string) => createHash("sha256").update(code.toLowerCase().replace(/[\s-]/g, "")).digest("hex");
export const isRecoveryCode = (code: string) => /^[a-z2-7]{4}(-?[a-z2-7]{4}){3}$/i.test(code.trim());
