import assert from "node:assert/strict";
import { constants, generateKeyPairSync, randomUUID, sign, type JsonWebKey, type KeyObject } from "node:crypto";
import { test } from "node:test";
import { checkLogoutToken, LOGOUT_EVENT, seenTokens } from "./back-channel.ts";

/* The logout token a provider posts (OpenID Connect Back-Channel Logout 1.0, section 2.6), checked with node:crypto. */

const ISSUER = "https://login.example.com";
const now = Date.UTC(2026, 10, 25, 12);
const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
const ec = generateKeyPairSync("ec", { namedCurve: "P-256" });
const jwk = (key: KeyObject, kid: string) => ({ ...key.export({ format: "jwk" }), kid, use: "sig" }) as JsonWebKey;
const published = [jwk(rsa.publicKey, "rsa-1"), jwk(ec.publicKey, "ec-1")];

function signed(claims: Record<string, unknown>, options: { alg?: string; kid?: string; key?: KeyObject; typ?: string } = {}) {
  const alg = options.alg ?? "RS256";
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const head = encode({ alg, kid: options.kid ?? (alg.startsWith("ES") ? "ec-1" : "rsa-1"), typ: options.typ ?? "logout+jwt" });
  const body = encode(claims);
  const data = Buffer.from(`${head}.${body}`);
  const key = options.key ?? (alg.startsWith("ES") ? ec.privateKey : rsa.privateKey);
  const signature = alg === "PS256" ? sign("sha256", data, { key, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: 32 })
    : alg.startsWith("ES") ? sign("sha256", data, { key, dsaEncoding: "ieee-p1363" }) : sign("sha256", data, key);
  return `${head}.${body}.${signature.toString("base64url")}`;
}
const claims = (change: Record<string, unknown> = {}) => ({
  iss: ISSUER, aud: "workspace", iat: Math.floor(now / 1000), jti: randomUUID(), sub: "ada-at-company", sid: "s-1", events: { [LOGOUT_EVENT]: {} }, ...change,
});
const expected = (keys = published) => ({ issuer: ISSUER, audience: "workspace", now, keys: async () => keys, seen: seenTokens(() => now) });

test("a logout token signed by a published key, for this workspace, names whom to sign out", async () => {
  for (const alg of ["RS256", "PS256", "ES256"]) {
    const taken = await checkLogoutToken(signed(claims(), { alg }), expected());
    assert.deepEqual([taken.issuer, taken.subject, taken.session], [ISSUER, "ada-at-company", "s-1"], alg);
  }
  // A key rotated in since the keys were read is found by reading them again.
  let reads = 0;
  const later = { ...expected(), keys: async (fresh: boolean) => { reads += 1; return fresh ? published : []; } };
  assert.equal((await checkLogoutToken(signed(claims()), later)).subject, "ada-at-company");
  assert.equal(reads, 2);
});

test("a logout token is refused when anything of section 2.6 does not hold", async () => {
  const other = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const refused = async (token: string, why: RegExp, check = expected()) => assert.rejects(checkLogoutToken(token, check), why);
  await refused(signed(claims(), { key: other.privateKey }), /signature/);
  await refused(signed(claims(), { kid: "unknown" }), /No key/);
  const unsigned = signed(claims()).split(".").slice(0, 2).join(".") + ".";
  // An unsigned token is refused before anything in it is read.
  await refused(unsigned.replace(/^[^.]+/, Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url")), /not a signed JWT/);
  await refused(`${unsigned.replace(/^[^.]+/, Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url"))}AAAA`, /algorithm none/);
  await refused(signed(claims(), { alg: "HS256" }), /algorithm/);
  await refused(signed(claims({ iss: "https://elsewhere.example.com" })), /issuer/);
  await refused(signed(claims({ aud: "another-tool" })), /another client/);
  await refused(signed(claims({ iat: Math.floor(now / 1000) - 3600 })), /too old/);
  await refused(signed(claims({ events: {} })), /logout event/);
  await refused(signed(claims({ nonce: "n" })), /nonce/);
  await refused(signed(claims({ sub: undefined, sid: undefined })), /neither/);
  await refused(signed(claims({ jti: undefined })), /no id/);
  await refused(signed(claims(), { typ: "JWT+id" }), /not a logout token/);
  // The same token twice is taken once.
  const once = expected();
  const token = signed(claims());
  await checkLogoutToken(token, once);
  await refused(token, /used before/, once);
});
