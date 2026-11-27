import { createHmac, timingSafeEqual } from "node:crypto";
import type { PlatformCredentials, PlatformDelivery } from "@open-workspace/core/chat-platform";

function header(headers: PlatformDelivery["headers"], name: string): string | undefined {
  const matches = Object.entries(headers).filter(([key]) => key.toLowerCase() === name);
  if (matches.length !== 1) return undefined;
  const value = matches[0][1];
  if (typeof value === "string") return value;
  if (Array.isArray(value) && value.length === 1 && typeof value[0] === "string") return value[0];
  return undefined;
}

/** Slack signs the timestamp as sent and the UTF-8 encoding of the original body. */
export function validSlackSignature(delivery: PlatformDelivery, credentials: PlatformCredentials, now: number): boolean {
  const secret = credentials?.signingSecret;
  if (typeof delivery?.rawBody !== "string" || !delivery.headers || typeof delivery.headers !== "object"
    || typeof secret !== "string" || !secret || !Number.isFinite(now)) return false;
  const timestamp = header(delivery.headers, "x-slack-request-timestamp");
  const signature = header(delivery.headers, "x-slack-signature");
  if (!timestamp || !/^\d+$/.test(timestamp) || !signature || !/^v0=[0-9a-f]{64}$/.test(signature)) return false;
  const seconds = Number(timestamp);
  if (!Number.isSafeInteger(seconds) || Math.abs(now - seconds * 1000) > 300_000) return false;

  const digest = createHmac("sha256", secret).update(`v0:${timestamp}:${delivery.rawBody}`, "utf8").digest("hex");
  const expected = Buffer.from(`v0=${digest}`);
  const received = Buffer.from(signature);
  return received.length === expected.length && timingSafeEqual(expected, received);
}
