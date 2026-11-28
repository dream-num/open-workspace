import { createPublicKey, verify } from "node:crypto";
import type { PlatformCredentials, PlatformDelivery } from "@open-workspace/core/chat-platform";
import { teamsServiceUrl } from "./hosts.ts";
import { entered, id, parsed, record } from "./json.ts";
import { readKeys } from "./keys.ts";

const guid = /^[0-9a-fA-F]{8}-([0-9a-fA-F]{4}-){3}[0-9a-fA-F]{12}$/;
/** Microsoft: "Industry-standard clock-skew is 5 minutes." */
export const clockSkew = 300_000;
/** The only channel this connector serves, and the endorsement its key must carry. */
export const teamsChannel = "msteams";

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

/** The token's three parts, read but not yet trusted. */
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

/**
 * The Bot Connector service's token, by the requirements of "Authenticate requests from the Bot Connector service to
 * your bot", every one of them: sent as a Bearer token; a JWT; issued by `https://api.botframework.com`, as the
 * metadata names; for the bot's app id; within its validity with five minutes of skew; signed with RS256 by a key
 * of the published set; that key endorsing the activity's channel; and its `serviceUrl` claim the activity's.
 * Beyond Microsoft's list, the service address must be one of Microsoft's, since replies are sent there, and the
 * activity must be for the installation's own tenant, which a single-tenant app serves alone.
 */
export function validTeamsDelivery(delivery: PlatformDelivery, credentials: PlatformCredentials, now: number, keys?: string): boolean | "forbidden" {
  const appId = entered(credentials, "appId"), tenantId = entered(credentials, "tenantId");
  const published = readKeys(keys);
  if (!appId || !guid.test(appId) || !tenantId || !guid.test(tenantId) || !published || typeof delivery?.rawBody !== "string" || !Number.isFinite(now)) return false;
  const token = bearerToken(delivery);
  if (!token) return false;
  const { header: head, claims } = token;
  // A header that names extensions the reader must understand (RFC 7515, `crit`) names none this connector does.
  if (head.alg !== "RS256" || !published.algorithms.includes("RS256") || !id(head.kid) || "crit" in head) return false;
  const key = published.keys.find(candidate => candidate.kid === head.kid);
  if (!key) return false;
  let valid = false;
  try {
    valid = verify("RSA-SHA256", Buffer.from(token.signed), createPublicKey({ key: { kty: "RSA", n: key.n, e: key.e }, format: "jwk" }), token.signature);
  } catch {
    // A key Microsoft did not publish in a usable form verifies nothing.
    return false;
  }
  if (!valid) return false;
  if (claims.iss !== published.issuer || claims.aud !== appId) return false;
  const expires = seconds(claims.exp), notBefore = claims.nbf === undefined ? undefined : seconds(claims.nbf);
  if (expires === undefined || now > expires + clockSkew) return false;
  if (claims.nbf !== undefined && (notBefore === undefined || now < notBefore - clockSkew)) return false;
  const activity = parsed(delivery.rawBody);
  if (!activity || activity.channelId !== teamsChannel) return false;
  // The token binds no body, so a captured one could carry an old message as new: the activity's own time must lie
  // within the token's life of now, with the skew (the review of BR4). A token without a start counts from its end.
  const issued = seconds(claims.nbf) ?? seconds(claims.iat);
  const life = issued === undefined ? 0 : Math.max(0, expires - issued);
  const sentAt = typeof activity.timestamp === "string" ? Date.parse(activity.timestamp) : NaN;
  if (!Number.isFinite(sentAt) || Math.abs(now - sentAt) > life + clockSkew) return false;
  if (typeof claims.serviceUrl !== "string" || claims.serviceUrl !== activity.serviceUrl || !teamsServiceUrl(activity.serviceUrl)) return false;
  const data = record(activity.channelData) && record(activity.channelData.tenant) ? activity.channelData.tenant.id : undefined;
  if (typeof data !== "string" || data.toLowerCase() !== tenantId.toLowerCase()) return false;
  // Microsoft: a token whose key does not endorse the activity's channel is refused with 403.
  return key.endorsements.includes(teamsChannel) ? true : "forbidden";
}

/** Whether the keys hold the one the delivery's token names, so that a refusal reads them again only when not. */
export function teamsKeyKnown(delivery: PlatformDelivery, keys: string): boolean {
  const named = bearerToken(delivery)?.header.kid;
  return id(named) && (readKeys(keys)?.keys.some(key => key.kid === named) ?? false);
}
