import { constants, createPublicKey, verify, type JsonWebKey, type KeyObject } from "node:crypto";

/*
 * OpenID Connect Back-Channel Logout 1.0, as the party that relies on the company's provider (ENT-011, EAT-10). When a
 * person is signed out or disabled at the provider, the provider posts a logout token to the workspace, server to
 * server, and the workspace ends their sessions. The token is a JWT the provider signed with one of the keys it
 * publishes; it is checked here with `node:crypto` alone, after section 2.6 of the specification: the signature by a
 * published key with an asymmetric algorithm the header names, the issuer, this workspace as its audience, its time,
 * the logout event, a subject, no nonce, and an id seen only once.
 */

/** The event a logout token carries (section 2.4). */
export const LOGOUT_EVENT = "http://schemas.openid.net/event/backchannel-logout";
/** How far a token's time may be from this server's: the provider's and this clock differ a little. */
const SKEW = 2 * 60 * 1000;
/** How old a logout token may be when it arrives. The specification leaves it to the relying party; a provider sends at once. */
export const LOGOUT_TOKEN_LIFE = 5 * 60 * 1000;

export class LogoutTokenError extends Error {}

/** What a checked logout token says: whom to sign out, at which provider, and its id. */
export interface LogoutClaims { issuer: string; subject?: string; session?: string; id: string; issuedAt: number }

const ALGORITHMS: Record<string, { hash: string | null; kty: string; pss?: number; ec?: boolean }> = {
  RS256: { hash: "sha256", kty: "RSA" }, RS384: { hash: "sha384", kty: "RSA" }, RS512: { hash: "sha512", kty: "RSA" },
  PS256: { hash: "sha256", kty: "RSA", pss: 32 }, PS384: { hash: "sha384", kty: "RSA", pss: 48 }, PS512: { hash: "sha512", kty: "RSA", pss: 64 },
  ES256: { hash: "sha256", kty: "EC", ec: true }, ES384: { hash: "sha384", kty: "EC", ec: true }, ES512: { hash: "sha512", kty: "EC", ec: true },
  EdDSA: { hash: null, kty: "OKP" },
};

function part(text: string | undefined): Record<string, unknown> {
  try {
    const value = JSON.parse(Buffer.from(text ?? "", "base64url").toString("utf8")) as unknown;
    if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch { /* answered below */ }
  throw new LogoutTokenError("The logout token is not a JWT.");
}

/**
 * Checks a logout token and answers what it says. `keys` answers the provider's published keys; asked with `fresh`, it
 * reads them again, for a key the provider has just rotated in. `seen` answers whether a token's id was taken before,
 * and remembers it until the time given.
 */
export async function checkLogoutToken(token: string, expected: {
  issuer: string; audience: string; now: number;
  keys(fresh: boolean): Promise<JsonWebKey[]>;
  seen(id: string, until: number): boolean;
}): Promise<LogoutClaims> {
  const [head, body, signature, ...rest] = token.split(".");
  if (rest.length || !head || !body || !signature) throw new LogoutTokenError("The logout token is not a signed JWT.");
  const header = part(head);
  const algorithm = typeof header.alg === "string" ? ALGORITHMS[header.alg] : undefined;
  // `none` and shared-secret algorithms are never taken: only a key the provider publishes proves the provider sent it.
  if (!algorithm) throw new LogoutTokenError(`The logout token's algorithm ${String(header.alg)} is not accepted.`);
  if (header.typ !== undefined && String(header.typ).toLowerCase() !== "logout+jwt" && String(header.typ).toLowerCase() !== "jwt") {
    throw new LogoutTokenError("The token is not a logout token.");
  }
  const pick = (keys: JsonWebKey[]) => keys.filter((key) => key.kty === algorithm.kty && (header.kid === undefined || (key as { kid?: string }).kid === header.kid)
    && ((key as { use?: string }).use === undefined || (key as { use?: string }).use === "sig"));
  let candidates = pick(await expected.keys(false));
  if (!candidates.length) candidates = pick(await expected.keys(true));
  if (!candidates.length) throw new LogoutTokenError("No key the provider publishes signed the logout token.");
  const data = Buffer.from(`${head}.${body}`);
  const proof = Buffer.from(signature, "base64url");
  const good = candidates.some((jwk) => {
    let key: KeyObject;
    try { key = createPublicKey({ key: jwk, format: "jwk" }); } catch { return false; }
    const options = algorithm.pss ? { key, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: algorithm.pss }
      : algorithm.ec ? { key, dsaEncoding: "ieee-p1363" as const } : key;
    try { return verify(algorithm.hash, data, options, proof); } catch { return false; }
  });
  if (!good) throw new LogoutTokenError("The logout token's signature does not verify.");

  const claims = part(body);
  if (claims.iss !== expected.issuer) throw new LogoutTokenError("The logout token is from another issuer.");
  const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!audiences.includes(expected.audience)) throw new LogoutTokenError("The logout token is for another client.");
  if (typeof claims.iat !== "number") throw new LogoutTokenError("The logout token has no time.");
  const issuedAt = claims.iat * 1000;
  if (issuedAt > expected.now + SKEW || issuedAt < expected.now - LOGOUT_TOKEN_LIFE - SKEW) throw new LogoutTokenError("The logout token is too old or from the future.");
  if (typeof claims.exp === "number" && claims.exp * 1000 < expected.now - SKEW) throw new LogoutTokenError("The logout token has expired.");
  const events = claims.events as Record<string, unknown> | undefined;
  if (!events || typeof events !== "object" || !events[LOGOUT_EVENT] || typeof events[LOGOUT_EVENT] !== "object") {
    throw new LogoutTokenError("The token carries no logout event.");
  }
  // A nonce would make it an ID token, which must never be taken for a logout token (section 2.6, step 6).
  if ("nonce" in claims) throw new LogoutTokenError("A logout token has no nonce.");
  const subject = typeof claims.sub === "string" && claims.sub ? claims.sub : undefined;
  const session = typeof claims.sid === "string" && claims.sid ? claims.sid : undefined;
  if (!subject && !session) throw new LogoutTokenError("The logout token names neither a subject nor a session.");
  if (typeof claims.jti !== "string" || !claims.jti) throw new LogoutTokenError("The logout token has no id.");
  if (expected.seen(`${claims.iss} ${claims.jti}`, issuedAt + LOGOUT_TOKEN_LIFE + 2 * SKEW)) throw new LogoutTokenError("The logout token was used before.");
  return { issuer: claims.iss, subject, session, id: claims.jti, issuedAt };
}

/** The ids of logout tokens taken, until each could no longer be taken anyway. */
export function seenTokens(clock: () => number = Date.now) {
  const ids = new Map<string, number>();
  return (id: string, until: number) => {
    const now = clock();
    for (const [key, end] of ids) if (end < now) ids.delete(key);
    if (ids.has(id)) return true;
    ids.set(id, until);
    return false;
  };
}
