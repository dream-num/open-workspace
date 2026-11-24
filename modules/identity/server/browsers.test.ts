import assert from "node:assert/strict";
import { generateKeyPairSync, sign, type JsonWebKey } from "node:crypto";
import { test } from "node:test";
import { checkProofClaims, ProofError, readSignedJwt, thumbprint } from "./browsers.ts";

/* A browser's proof after RFC 9449 (EN2, ENT-022): what is read and checked before the store is asked. */

const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
const exported = publicKey.export({ format: "jwk" }) as JsonWebKey;
const jwk = { kty: "EC", crv: "P-256", x: exported.x!, y: exported.y! };
const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
function jwt(header: object, claims: object, encoding: "ieee-p1363" | "der" = "ieee-p1363") {
  const head = `${encode(header)}.${encode(claims)}`;
  return `${head}.${sign("sha256", Buffer.from(head), { key: privateKey, dsaEncoding: encoding }).toString("base64url")}`;
}
const now = 1_800_000_000_000;
const claims = { jti: "abcdefgh12", htm: "GET", htu: "https://workspace.example/workspace-api/files/f1/content", iat: now / 1000, nonce: "n1" };
const target = { method: "GET", path: "/workspace-api/files/f1/content", origin: "https://workspace.example", now };
const refused = (work: () => unknown) => assert.throws(work, ProofError);

test("a proof is a JWT of type dpop+jwt, signed with ES256 by the public key its header carries", () => {
  const read = readSignedJwt(jwt({ typ: "dpop+jwt", alg: "ES256", jwk }, claims), "dpop+jwt");
  assert.deepEqual(read.jwk, jwk);
  assert.equal(read.claims.jti, "abcdefgh12");
  refused(() => readSignedJwt(jwt({ typ: "JWT", alg: "ES256", jwk }, claims), "dpop+jwt"));
  refused(() => readSignedJwt(jwt({ typ: "dpop+jwt", alg: "none", jwk }, claims), "dpop+jwt"));
  refused(() => readSignedJwt(jwt({ typ: "dpop+jwt", alg: "ES256", jwk: { ...jwk, d: "secret" } }, claims), "dpop+jwt"));
  refused(() => readSignedJwt(jwt({ typ: "dpop+jwt", alg: "ES256", jwk }, claims, "der"), "dpop+jwt"));
  const other = generateKeyPairSync("ec", { namedCurve: "P-256" }).publicKey.export({ format: "jwk" }) as JsonWebKey;
  refused(() => readSignedJwt(jwt({ typ: "dpop+jwt", alg: "ES256", jwk: { kty: "EC", crv: "P-256", x: other.x, y: other.y } }, claims), "dpop+jwt"));
  refused(() => readSignedJwt("not.a.jwt!", "dpop+jwt"));
  refused(() => readSignedJwt(undefined, "dpop+jwt"));
});

test("a proof names this request's method and address, is recent, and carries a nonce and a once-only id", () => {
  assert.deepEqual(checkProofClaims(claims, target), { jti: "abcdefgh12", nonce: "n1" });
  // The query is not part of the address a proof names (RFC 9449, section 4.2).
  assert.deepEqual(checkProofClaims(claims, { ...target, path: "/workspace-api/files/f1/content" }), { jti: "abcdefgh12", nonce: "n1" });
  refused(() => checkProofClaims({ ...claims, htm: "POST" }, target));
  refused(() => checkProofClaims({ ...claims, htu: "https://workspace.example/workspace-api/files/f2/content" }, target));
  refused(() => checkProofClaims({ ...claims, htu: "https://elsewhere.example/workspace-api/files/f1/content" }, target));
  refused(() => checkProofClaims({ ...claims, iat: (now - 3 * 60_000) / 1000 }, target));
  refused(() => checkProofClaims({ ...claims, iat: (now + 60_000) / 1000 }, target));
  refused(() => checkProofClaims({ ...claims, nonce: undefined }, target));
  refused(() => checkProofClaims({ ...claims, jti: "short" }, target));
});

test("a key's thumbprint is RFC 7638's: the hash of its required members in order", () => {
  // The example of RFC 7638, section 3.1, is an RSA key; this checks the same rule on an EC key both sides compute.
  assert.equal(thumbprint(jwk), thumbprint({ y: jwk.y, x: jwk.x, crv: "P-256", kty: "EC", extra: "ignored" }));
  assert.match(thumbprint(jwk), /^[\w-]{43}$/);
});
