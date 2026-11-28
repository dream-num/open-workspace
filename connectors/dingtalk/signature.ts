import { createHmac, timingSafeEqual } from "node:crypto";
import type { PlatformCredentials, PlatformDelivery } from "@open-workspace/core/chat-platform";
import { entered, header } from "./values.ts";

/** DingTalk refuses a timestamp more than one hour from the receiver's clock, and so does the connector. */
export const signatureWindow = 3_600_000;

/** DingTalk's signature: the Base64 of an HMAC-SHA256 under the client secret, over the timestamp, a line break and the client secret. */
export function dingtalkSign(timestamp: string, clientSecret: string): string {
  return createHmac("sha256", clientSecret).update(timestamp + "\n" + clientSecret, "utf8").digest("base64");
}

function signed(delivery: PlatformDelivery): { timestamp: string; sign: string } | undefined {
  if (!delivery?.headers || typeof delivery.headers !== "object") return undefined;
  const timestamp = header(delivery.headers, "timestamp"), sign = header(delivery.headers, "sign");
  // A timestamp in milliseconds, and the 32 bytes of an HMAC-SHA256 in Base64. The last character before the padding
  // carries two bits that encode nothing, and a decoder ignores them, so four strings decode to the same bytes: only
  // the one whose unused bits are zero, the one an encoder writes, is accepted.
  if (!timestamp || !sign || !/^\d{1,16}$/.test(timestamp) || !/^[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]=$/.test(sign)) return undefined;
  return { timestamp, sign };
}

/**
 * The `timestamp` and `sign` headers. DingTalk signs the time and not the body, so a verified delivery proves only that
 * DingTalk sent something with this signature: the caller takes the signature with the first delivery that carries
 * it (`dingtalkSignatureId`), and no other body is accepted under it.
 */
export function validDingtalkDelivery(delivery: PlatformDelivery, credentials: PlatformCredentials, now: number): boolean {
  if (typeof delivery?.rawBody !== "string" || !Number.isFinite(now)) return false;
  const clientSecret = entered(credentials, "clientSecret");
  const found = signed(delivery);
  if (clientSecret === undefined || !found) return false;
  if (Math.abs(now - Number(found.timestamp)) > signatureWindow) return false;
  const expected = createHmac("sha256", clientSecret).update(found.timestamp + "\n" + clientSecret, "utf8").digest();
  const received = Buffer.from(found.sign, "base64");
  return received.length === expected.length && timingSafeEqual(expected, received);
}

/**
 * The signature a delivery carries, which the caller takes once. A valid signature is a function of its timestamp.
 * The id is made of the decoded bytes and not of the string as it was sent, so that no other spelling of a signature
 * already taken is a signature not taken yet.
 */
export function dingtalkSignatureId(delivery: PlatformDelivery): string | undefined {
  const found = signed(delivery);
  return found && found.timestamp + "\n" + Buffer.from(found.sign, "base64").toString("hex");
}
