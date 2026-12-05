import { isUtf8 } from "node:buffer";
import { createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { PlatformCredentials, PlatformDelivery } from "@open-workspace/core/chat-platform";
import { extractEncrypt, parseWecomXml } from "./xml.ts";

/** Five-minute replay tolerance on WeCom callback timestamps, matching Slack and Feishu. */
export const wecomTimestampWindow = 300_000;

/** Internal header set only by `openWecom` after verifying `receiveId === corpId` inside the AES-256-CBC envelope. */
export const verifiedCorpHeader = "x-wecom-verified-corp";

/** A credential the installation has, or undefined while it was not entered. */
export const entered = (credentials: PlatformCredentials | undefined, id: string): string | undefined => {
  const value = credentials?.[id];
  return typeof value === "string" && value.length > 0 ? value : undefined;
};

/** Constant-time equality over arbitrary UTF-8 strings using SHA-256 digests so lengths are not leaked. */
export function sameSecret(left: string, right: string): boolean {
  const a = createHash("sha256").update(left, "utf8").digest();
  const b = createHash("sha256").update(right, "utf8").digest();
  return timingSafeEqual(a, b);
}

/** Reads a single non-empty query parameter, or undefined when absent, empty, or repeated. */
export function queryParam(query: PlatformDelivery["query"], name: string): string | undefined {
  if (!query || typeof query !== "object") return undefined;
  const value = query[name];
  if (typeof value === "string") return value.length > 0 ? value : undefined;
  if (Array.isArray(value) && value.length === 1 && typeof value[0] === "string" && value[0].length > 0) return value[0];
  return undefined;
}

/** Parses a WeCom timestamp (Unix seconds, or milliseconds if 11+ digits) into Unix milliseconds. */
export function parseTimestampMs(timestamp: string): number | undefined {
  if (!/^\d{1,16}$/.test(timestamp)) return undefined;
  const value = Number(timestamp);
  if (!Number.isSafeInteger(value)) return undefined;
  return timestamp.length >= 11 ? value : value * 1000;
}

/**
 * WeCom callback signature: lexicographically sort `[token, timestamp, nonce, encrypted]` by UTF-16/ASCII code point,
 * concatenate without separator, and compute SHA-1 hex digest.
 */
export function wecomSignature(token: string, timestamp: string, nonce: string, encrypted: string): string {
  const parts = [token, timestamp, nonce, encrypted].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return createHash("sha1").update(parts.join(""), "utf8").digest("hex");
}

/** Constant-time verification of a 40-character hexadecimal WeCom SHA-1 `msg_signature`. */
export function verifyWecomSignature(signature: string, token: string, timestamp: string, nonce: string, encrypted: string): boolean {
  if (!/^[0-9a-fA-F]{40}$/.test(signature)) return false;
  const parts = [token, timestamp, nonce, encrypted].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const expected = createHash("sha1").update(parts.join(""), "utf8").digest();
  const received = Buffer.from(signature, "hex");
  return received.length === expected.length && timingSafeEqual(expected, received);
}

/** Decodes WeCom's 43-character Base64 `EncodingAESKey` into its 32-byte AES-256 key. */
export function decodeEncodingAesKey(encodingAesKey: string): Buffer | undefined {
  if (!/^[A-Za-z0-9+/]{43}$/.test(encodingAesKey)) return undefined;
  const key = Buffer.from(encodingAesKey + "=", "base64");
  return key.length === 32 ? key : undefined;
}

/**
 * Decrypts a WeCom AES-256-CBC Base64 ciphertext (`echostr` or `<Encrypt>`), validates 32-byte PKCS#7 padding,
 * extracts `random(16) || msg_len(4 BE) || msg || receiveId`, and strictly verifies `receiveId === expectedCorpId`
 * in constant time. Never throws or leaks secrets.
 */
export function decryptWecom(encrypted: string, encodingAesKey: string, expectedCorpId: string): string | undefined {
  if (!encrypted || !expectedCorpId || !/^[A-Za-z0-9+/]+={0,2}$/.test(encrypted)) return undefined;
  const aesKey = decodeEncodingAesKey(encodingAesKey);
  if (!aesKey) return undefined;
  const cipherBuf = Buffer.from(encrypted, "base64");
  if (cipherBuf.length < 32 || cipherBuf.length % 16 !== 0) return undefined;
  let raw: Buffer;
  try {
    const decipher = createDecipheriv("aes-256-cbc", aesKey, aesKey.subarray(0, 16));
    // WeCom uses 32-byte block PKCS#7 padding (1..32), not Node's default 16-byte AES PKCS#7 padding.
    decipher.setAutoPadding(false);
    raw = Buffer.concat([decipher.update(cipherBuf), decipher.final()]);
  } catch {
    return undefined;
  }
  if (raw.length < 32) return undefined;
  const pad = raw[raw.length - 1];
  if (pad < 1 || pad > 32 || pad > raw.length) return undefined;
  let badPad = 0;
  for (let i = raw.length - pad; i < raw.length; i++) badPad |= raw[i] ^ pad;
  if (badPad !== 0) return undefined;

  const plain = raw.subarray(0, raw.length - pad);
  if (plain.length < 20) return undefined;
  const msgLen = plain.readUInt32BE(16);
  if (20 + msgLen > plain.length) return undefined;
  const msgBuf = plain.subarray(20, 20 + msgLen);
  const receiveIdBuf = plain.subarray(20 + msgLen);
  if (!isUtf8(msgBuf) || !isUtf8(receiveIdBuf)) return undefined;
  if (!sameSecret(receiveIdBuf.toString("utf8"), expectedCorpId)) return undefined;
  return msgBuf.toString("utf8");
}

/**
 * Encrypts a UTF-8 plaintext with WeCom's AES-256-CBC envelope (`random(16) || msg_len(4 BE) || msg || receiveId`)
 * and 32-byte block PKCS#7 padding. Used by fixtures and unit tests.
 */
export function encryptWecom(plain: string, encodingAesKey: string, receiveId: string, random16?: Buffer): string {
  const aesKey = decodeEncodingAesKey(encodingAesKey);
  if (!aesKey) throw new Error("WeCom EncodingAESKey must be 43 Base64 characters.");
  const rand = random16 ?? randomBytes(16);
  if (rand.length !== 16) throw new Error("Random prefix must be 16 bytes.");
  const msgBuf = Buffer.from(plain, "utf8");
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(msgBuf.length, 0);
  const idBuf = Buffer.from(receiveId, "utf8");
  const unpadded = Buffer.concat([rand, lenBuf, msgBuf, idBuf]);
  const pad = 32 - (unpadded.length % 32);
  const padded = Buffer.concat([unpadded, Buffer.alloc(pad, pad)]);
  const cipher = createCipheriv("aes-256-cbc", aesKey, aesKey.subarray(0, 16));
  cipher.setAutoPadding(false);
  return Buffer.concat([cipher.update(padded), cipher.final()]).toString("base64");
}

function isChallengeRequest(delivery: PlatformDelivery): boolean {
  return delivery.method === "GET" || (delivery.method === undefined && delivery.rawBody === "" && queryParam(delivery.query, "echostr") !== undefined);
}

/**
 * Verifies a WeCom callback delivery before decryption:
 * - `GET` URL verification: checks `msg_signature`, `timestamp`, `nonce`, `echostr` in query and replay window.
 * - `POST` XML callback: checks `msg_signature`, `timestamp`, `nonce` in query, replay window, and `<Encrypt>` in XML.
 */
export function validWecomDelivery(delivery: PlatformDelivery, credentials: PlatformCredentials, now: number): boolean {
  if (!delivery || typeof delivery.rawBody !== "string" || !delivery.headers || typeof delivery.headers !== "object" || !Number.isFinite(now)) return false;
  const token = entered(credentials, "token");
  if (token === undefined) return false;
  const msgSignature = queryParam(delivery.query, "msg_signature");
  const timestamp = queryParam(delivery.query, "timestamp");
  const nonce = queryParam(delivery.query, "nonce");
  if (!msgSignature || !timestamp || !nonce) return false;
  const signedAt = parseTimestampMs(timestamp);
  if (signedAt === undefined || Math.abs(now - signedAt) > wecomTimestampWindow) return false;

  if (isChallengeRequest(delivery)) {
    const echostr = queryParam(delivery.query, "echostr");
    if (!echostr) return false;
    return verifyWecomSignature(msgSignature, token, timestamp, nonce, echostr);
  }
  const encrypted = extractEncrypt(delivery.rawBody);
  if (!encrypted) return false;
  return verifyWecomSignature(msgSignature, token, timestamp, nonce, encrypted);
}

/** Strips any spoofed internal headers before attaching the cryptographically verified CorpID. */
function sanitizedHeaders(headers: PlatformDelivery["headers"], corpId?: string): Record<string, string | readonly string[] | undefined> {
  const clean: Record<string, string | readonly string[] | undefined> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === verifiedCorpHeader) continue;
    clean[key] = value;
  }
  if (corpId !== undefined) clean[verifiedCorpHeader] = corpId;
  return clean;
}

/**
 * Decrypts a verified WeCom delivery with `encodingAesKey` and strictly verifies `receiveId === corpId`:
 * - For `GET` URL verification, decrypts `query.echostr` and returns `{ rawBody: decryptedEchostr, method: "GET" }`.
 * - For `POST` XML events, decrypts `<Encrypt>`, ensures valid XML, verifies `<ToUserName>` (when present) matches
 *   `corpId`, and returns the plaintext XML delivery.
 */
export function openWecom(delivery: PlatformDelivery, credentials: PlatformCredentials): PlatformDelivery | undefined {
  if (!delivery || typeof delivery.rawBody !== "string" || !delivery.headers || typeof delivery.headers !== "object") return undefined;
  const encodingAesKey = entered(credentials, "encodingAesKey");
  const corpId = entered(credentials, "corpId");
  if (encodingAesKey === undefined || corpId === undefined) return undefined;

  if (isChallengeRequest(delivery)) {
    const echostr = queryParam(delivery.query, "echostr");
    if (!echostr) return undefined;
    const plain = decryptWecom(echostr, encodingAesKey, corpId);
    if (plain === undefined) return undefined;
    return { headers: sanitizedHeaders(delivery.headers, corpId), rawBody: plain, query: delivery.query, method: "GET" };
  }

  const encrypted = extractEncrypt(delivery.rawBody);
  if (!encrypted) return undefined;
  const plainXml = decryptWecom(encrypted, encodingAesKey, corpId);
  if (plainXml === undefined) return undefined;
  const parsed = parseWecomXml(plainXml);
  if (!parsed) return undefined;
  // When the inner XML names <ToUserName>, it must also match the authenticated CorpID.
  if (parsed.fields.ToUserName !== undefined && !sameSecret(parsed.fields.ToUserName, corpId)) return undefined;
  return { headers: sanitizedHeaders(delivery.headers, corpId), rawBody: plainXml, query: delivery.query, method: "POST" };
}
