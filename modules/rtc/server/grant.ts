import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { JOIN_GRANT_AUDIENCE, callActions, type JoinGrantClaims } from "@open-workspace/core/call";
import { WorkspaceError } from "@open-workspace/core/errors";

const mac = (key: string, body: string) => createHmac("sha256", key).update(body).digest();
export const newGrantId = () => randomBytes(16).toString("base64url");

export function signGrant(claims: JoinGrantClaims, key: string): string {
  const body = Buffer.from(JSON.stringify(claims)).toString("base64url");
  return body + "." + mac(key, body).toString("base64url");
}
const invalid = () => new WorkspaceError("unauthenticated", "This join grant is not valid. Join the call again.");

export function verifyGrant(grant: string, key: string, now: number, lifetime: number): JoinGrantClaims {
  if (typeof grant !== "string" || grant.length > 8192) throw invalid();
  const parts = grant.split(".");
  if (parts.length !== 2 || !/^[a-zA-Z0-9_-]+$/.test(parts[0]) || !/^[a-zA-Z0-9_-]{43}$/.test(parts[1])) throw invalid();
  const signature = Buffer.from(parts[1], "base64url");
  if (!timingSafeEqual(mac(key, parts[0]), signature)) throw invalid();
  let claims: JoinGrantClaims;
  try { claims = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8")); } catch { throw invalid(); }
  if (!claims || claims.v !== 1 || claims.aud !== JOIN_GRANT_AUDIENCE ||
      ![claims.org, claims.call, claims.participant, claims.endpoint, claims.sub, claims.jti].every(id => typeof id === "string" && id.length > 0) ||
      ![claims.iat, claims.exp, claims.policy, claims.epoch].every(value => Number.isSafeInteger(value) && value >= 0) ||
      (claims.connectionEpoch !== undefined && (!Number.isSafeInteger(claims.connectionEpoch) || claims.connectionEpoch < 1)) ||
      claims.iat > now || claims.exp <= now || claims.exp <= claims.iat || claims.exp - claims.iat > lifetime ||
      !Array.isArray(claims.actions) || !claims.actions.every(action => callActions.includes(action))) throw invalid();
  return claims;
}
