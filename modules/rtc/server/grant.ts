import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { JOIN_GRANT_AUDIENCE, type JoinGrantClaims } from "@open-workspace/core/call";
import { WorkspaceError } from "@open-workspace/core/errors";

/*
 * Join grants (RTC-023): the claims as base64url JSON and an HMAC-SHA256 of them, with a key only the workspace's API
 * machines hold. mediasoup's own authentication is not assumed. Verifying checks the signature, the audience and the
 * lifetime; that it is used once, and by whom, the signaling gateway checks against the store and the session.
 */

const encode = (value: Buffer | string) => Buffer.from(value).toString("base64url");
const mac = (key: Buffer, body: string) => createHmac("sha256", key).update(body).digest();

export const newGrantId = () => randomBytes(16).toString("base64url");

export function signGrant(claims: JoinGrantClaims, key: Buffer): string {
  const body = encode(JSON.stringify(claims));
  return `${body}.${encode(mac(key, body))}`;
}

/** The claims of a grant this workspace signed and that is still valid, or a refusal that says nothing of why beyond "not valid". */
export function verifyGrant(grant: string, key: Buffer, nowSeconds: number): JoinGrantClaims {
  const refused = new WorkspaceError("unauthenticated", "This join grant is not valid. Join the call again.");
  const [body, signature, ...rest] = grant.split(".");
  if (!body || !signature || rest.length) throw refused;
  const given = Buffer.from(signature, "base64url");
  const expected = mac(key, body);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) throw refused;
  let claims: JoinGrantClaims;
  try { claims = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as JoinGrantClaims; } catch { throw refused; }
  if (claims.v !== 1 || claims.aud !== JOIN_GRANT_AUDIENCE) throw refused;
  if (typeof claims.exp !== "number" || claims.exp < nowSeconds) throw new WorkspaceError("unauthenticated", "This join grant has expired. Join the call again.");
  return claims;
}
