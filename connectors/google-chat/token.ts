import { createPublicKey, verify } from "node:crypto";
import type { PlatformCredentials, PlatformDelivery } from "@open-workspace/core/chat-platform";
import { clockSkew, maxTokenLife } from "./hosts.ts";
import { customerId, domainId, entered, id, parsed, projectNumber, record } from "./json.ts";
import { readKeys } from "./keys.ts";

/** One value for the name, whatever its case, or `false` when the header is repeated or malformed. */
function header(headers: PlatformDelivery["headers"], name: string): string | undefined | false {
  const matches = Object.entries(headers).filter(([key]) => key.toLowerCase() === name);
  if (!matches.length) return undefined;
  if (matches.length !== 1) return false;
  const value = matches[0][1];
  if (typeof value === "string") return value;
  return Array.isArray(value) && value.length === 1 && typeof value[0] === "string" ? value[0] : false;
}

const base64url = (part: string) => /^[A-Za-z0-9_-]+$/.test(part) ? Buffer.from(part, "base64url") : undefined;

/** The bearer token's three parts, read but not yet trusted. */
export function bearerToken(delivery: PlatformDelivery) {
  if (!delivery?.headers || typeof delivery.headers !== "object") return undefined;
  const value = header(delivery.headers, "authorization");
  const token = typeof value === "string" ? value.match(/^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/i)?.[1] : undefined;
  if (!token) return undefined;
  const [head, body, signature] = token.split(".");
  const decoded = [head, body].map(part => base64url(part)?.toString("utf8"));
  const protectedHeader = decoded[0] === undefined ? undefined : parsed(decoded[0]);
  const claims = decoded[1] === undefined ? undefined : parsed(decoded[1]);
  const signed = base64url(signature);
  if (!protectedHeader || !claims || !signed) return undefined;
  return { header: protectedHeader, claims, signed: head + "." + body, signature: signed };
}

const seconds = (value: unknown) => typeof value === "number" && Number.isFinite(value) ? value * 1000 : undefined;

/** The interaction event a delivery carries, or nothing when its body is not one. */
export const eventOf = (delivery: PlatformDelivery) => typeof delivery?.rawBody === "string" ? parsed(delivery.rawBody) : undefined;

/** When the event happened, in Unix milliseconds: its `eventTime`, a timestamp in RFC 3339. */
export function eventTime(event: Record<string, unknown>): number | undefined {
  const at = typeof event.eventTime === "string" ? Date.parse(event.eventTime) : NaN;
  return Number.isSafeInteger(at) ? at : undefined;
}

/**
 * The bearer token of a request from Google Chat to an app whose authentication audience is its project number, by
 * "Verify requests from Google Chat" and the library call its samples make (`verifySignedJwtWithCertsAsync`): sent as
 * a Bearer token; a JWT signed with RS256 by a key the issuer published; issued by `chat@system.gserviceaccount.com`;
 * for the installation's project number; issued and expiring, used within that time with five minutes of skew, and
 * expiring within a day. Beyond Google's list: the token binds no body, so the event's own time must lie within the
 * token's life of now, a space that names its Google Workspace customer must name the installation's, and the person
 * who acted, and the message's sender, must be of the installation's Google Workspace domain.
 */
export function validGoogleChatDelivery(delivery: PlatformDelivery, credentials: PlatformCredentials, now: number, keys?: string): boolean {
  const project = entered(credentials, "projectNumber"), customer = entered(credentials, "customerId"), domain = entered(credentials, "domainId");
  const published = readKeys(keys);
  if (!project || !projectNumber.test(project) || !customer || !customerId.test(customer) || !domain || !domainId.test(domain) || !published || typeof delivery?.rawBody !== "string" || !Number.isFinite(now)) return false;
  const token = bearerToken(delivery);
  if (!token) return false;
  const { header: head, claims } = token;
  // A header that names extensions the reader must understand (RFC 7515, `crit`) names none this connector does.
  if (head.alg !== "RS256" || !id(head.kid) || "crit" in head) return false;
  const key = published.keys.find(candidate => candidate.kid === head.kid);
  if (!key) return false;
  let valid = false;
  try {
    valid = verify("RSA-SHA256", Buffer.from(token.signed), createPublicKey({ key: { kty: "RSA", n: key.n, e: key.e }, format: "jwk" }), token.signature);
  } catch {
    return false;
  }
  if (!valid) return false;
  if (claims.iss !== published.issuer || claims.aud !== project) return false;
  const issued = seconds(claims.iat), expires = seconds(claims.exp);
  if (issued === undefined || expires === undefined || expires >= now + maxTokenLife) return false;
  if (now < issued - clockSkew || now > expires + clockSkew) return false;
  const event = parsed(delivery.rawBody);
  if (!event) return false;
  // A captured token could carry an old event as new: its time must lie within the token's life of now, with the skew.
  const at = eventTime(event);
  if (at === undefined || Math.abs(now - at) > Math.max(0, expires - issued) + clockSkew) return false;
  // Google Chat names a space's customer only for spaces of a Google Workspace customer. Where it does, it is the installation's.
  const spaces = [event.space, record(event.message) ? event.message.space : undefined].filter(record);
  for (const space of spaces) {
    if (space.customer !== undefined && space.customer !== "customers/" + customer) return false;
  }
  // The person is of the company only by their domain: nothing else on the event says so, and a space's customer is
  // absent in a direct message. Someone of another company, or without a domain, is refused; a bot that names none is
  // read as a bot. The message's sender, which `read` holds to be the same user, may name a domain too, and then the same.
  const user = record(event.user) ? event.user : undefined;
  if (user && !(user.type === "BOT" && user.domainId === undefined) && user.domainId !== domain) return false;
  const sender = record(event.message) && record(event.message.sender) ? event.message.sender : undefined;
  if (sender && sender.domainId !== undefined && sender.domainId !== domain) return false;
  return true;
}

/** Whether the keys hold the one the delivery's token names, so that a refusal reads them again only when not. */
export function googleChatKeyKnown(delivery: PlatformDelivery, keys: string): boolean {
  const named = bearerToken(delivery)?.header.kid;
  return id(named) && (readKeys(keys)?.keys.some(key => key.kid === named) ?? false);
}
