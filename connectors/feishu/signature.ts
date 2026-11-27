import { createHash, timingSafeEqual } from "node:crypto";
import type { PlatformCredentials, PlatformDelivery } from "@open-workspace/core/chat-platform";
import { entered, parsed, plainBody } from "./encryption.ts";

const names = ["x-lark-request-timestamp", "x-lark-request-nonce", "x-lark-signature"] as const;
// Feishu publishes no tolerance. Five minutes is Slack's, which the workspace's other signed callbacks also use.
const window = 300_000;

/** One value for the name, whatever its case, or `false` when the header is repeated or malformed. */
function header(headers: PlatformDelivery["headers"], name: string): string | undefined | false {
  const matches = Object.entries(headers).filter(([key]) => key.toLowerCase() === name);
  if (!matches.length) return undefined;
  if (matches.length !== 1) return false;
  const value = matches[0][1];
  if (typeof value === "string") return value;
  return Array.isArray(value) && value.length === 1 && typeof value[0] === "string" ? value[0] : false;
}

function same(expected: string, received: string): boolean {
  const a = createHash("sha256").update(expected, "utf8").digest(), b = createHash("sha256").update(received, "utf8").digest();
  return timingSafeEqual(a, b);
}

/** Feishu's page names no unit for the timestamp. Seconds stay below eleven digits for three thousand years. */
function milliseconds(timestamp: string): number | undefined {
  if (!/^\d{1,16}$/.test(timestamp)) return undefined;
  const value = Number(timestamp);
  return timestamp.length >= 11 ? value : value * 1000;
}

/**
 * An event is signed: SHA-256 over timestamp, nonce, Encrypt Key and the body as it arrived, in that order.
 * The request that checks the address is not signed. It is the encrypted body alone, and what proves it is that
 * the Encrypt Key opens it and the Verification Token inside is the app's.
 */
export function validFeishuDelivery(delivery: PlatformDelivery, credentials: PlatformCredentials, now: number): boolean {
  if (typeof delivery?.rawBody !== "string" || !delivery.headers || typeof delivery.headers !== "object" || !Number.isFinite(now)) return false;
  const encryptKey = entered(credentials, "encryptKey"), verificationToken = entered(credentials, "verificationToken");
  if (encryptKey === undefined) return false;
  const [timestamp, nonce, signature] = names.map(name => header(delivery.headers, name));
  if (timestamp === undefined && nonce === undefined && signature === undefined) {
    if (verificationToken === undefined) return false;
    const plain = plainBody(delivery.rawBody, encryptKey);
    const challenge = plain === undefined ? undefined : parsed(plain);
    return challenge?.type === "url_verification" && typeof challenge.token === "string" && same(verificationToken, challenge.token);
  }
  if (!timestamp || !nonce || !signature || !/^[0-9a-fA-F]{64}$/.test(signature)) return false;
  const signedAt = milliseconds(timestamp);
  if (signedAt === undefined || Math.abs(now - signedAt) > window) return false;
  const digest = createHash("sha256").update(timestamp + nonce + encryptKey, "utf8").update(delivery.rawBody, "utf8").digest();
  const received = Buffer.from(signature, "hex");
  return received.length === digest.length && timingSafeEqual(digest, received);
}
