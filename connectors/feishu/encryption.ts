import { isUtf8 } from "node:buffer";
import { createDecipheriv, createHash } from "node:crypto";
import type { PlatformCredentials, PlatformDelivery } from "@open-workspace/core/chat-platform";

const record = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** A credential the installation has, or nothing while it was not entered. */
export const entered = (credentials: PlatformCredentials, id: string): string | undefined => {
  const value = credentials?.[id];
  return typeof value === "string" && value.length > 0 ? value : undefined;
};

export function parsed(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text);
    if (record(value)) return value;
  } catch {
    // What does not parse is not a delivery.
  }
  return undefined;
}

/** AES-256-CBC: the key is the SHA-256 of the Encrypt Key, and the first 16 bytes of the decoded text are the IV. */
export function decrypted(encrypted: string, encryptKey: string): string | undefined {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encrypted)) return undefined;
  const data = Buffer.from(encrypted, "base64");
  if (data.length < 32 || data.length % 16 !== 0) return undefined;
  try {
    const decipher = createDecipheriv("aes-256-cbc", createHash("sha256").update(encryptKey, "utf8").digest(), data.subarray(0, 16));
    const plain = Buffer.concat([decipher.update(data.subarray(16)), decipher.final()]);
    return isUtf8(plain) ? plain.toString("utf8") : undefined;
  } catch {
    // Another key leaves padding that does not check. The error names nothing worth keeping.
    return undefined;
  }
}

/** The plain body of `{"encrypt": "…"}`, only when it is a JSON object: CBC does not authenticate, so bytes that
 * another key happens to unpad are refused here and not handed on as a delivery. */
export function plainBody(rawBody: string, encryptKey: string): string | undefined {
  const sealed = parsed(rawBody)?.encrypt;
  if (typeof sealed !== "string") return undefined;
  const plain = decrypted(sealed, encryptKey);
  return plain !== undefined && parsed(plain) ? plain : undefined;
}

/** After verification. A signed body that carries no `encrypt` is already plain and is returned as it arrived. */
export function openFeishu(delivery: PlatformDelivery, credentials: PlatformCredentials): PlatformDelivery | undefined {
  const encryptKey = entered(credentials, "encryptKey");
  const envelope = encryptKey !== undefined && typeof delivery?.rawBody === "string" ? parsed(delivery.rawBody) : undefined;
  if (encryptKey === undefined || !envelope) return undefined;
  if (!("encrypt" in envelope)) return delivery;
  const rawBody = plainBody(delivery.rawBody, encryptKey);
  return rawBody === undefined ? undefined : { headers: delivery.headers, rawBody };
}
