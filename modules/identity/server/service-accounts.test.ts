import assert from "node:assert/strict";
import { generateKeyPairSync, randomUUID, sign, type KeyObject } from "node:crypto";
import { test } from "node:test";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { StoredServiceCredential } from "./apps-repository.ts";
import { basicCredentials, publicKeyOf, verifiedAssertion } from "./service-accounts.ts";

/*
 * The parts of a service account's sign-in that decide by themselves (K6): which keys may be registered, which
 * signed assertions are taken, and how a client's id and secret are read. The keys are made here and thrown away.
 * What needs the store, attempts, rotation and the audit, is tested with the server (apps/api/src/service-accounts.test.ts).
 */

const NOW = 1_800_000_000_000;
const CLIENT = "0b0c9f4e-7a4b-4f44-9d5c-6a8b0c7d1e2f";
const AUDIENCES = ["https://workspace.example", "https://workspace.example/workspace-api/oauth/token"];
const part = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
const refused = (work: () => unknown) => {
  try { work(); } catch (error) { if (error instanceof WorkspaceError) return error.message; throw error; }
  assert.fail("it was not refused");
};

function keyPair(kind: "ed25519" | "p256") {
  const pair = kind === "ed25519" ? generateKeyPairSync("ed25519") : generateKeyPairSync("ec", { namedCurve: "P-256" });
  const { jwk, algorithm } = publicKeyOf(pair.publicKey.export({ format: "jwk" }));
  const credential: StoredServiceCredential = { id: randomUUID(), accountId: CLIENT, kind: "key", publicKey: JSON.stringify(jwk), algorithm, createdBy: "ada", createdAt: 1 };
  return { ...pair, credential, algorithm };
}
function assertion(key: KeyObject, algorithm: string, claims: object, header: object = {}) {
  const signed = `${part({ alg: algorithm, typ: "JWT", ...header })}.${part(claims)}`;
  const signature = algorithm === "ES256" ? sign("sha256", Buffer.from(signed), { key, dsaEncoding: "ieee-p1363" }) : sign(null, Buffer.from(signed), key);
  return `${signed}.${signature.toString("base64url")}`;
}
const claims = (change: object = {}) => ({ iss: CLIENT, sub: CLIENT, aud: AUDIENCES[1], exp: NOW / 1000 + 60, jti: "j-1", ...change });

test("only the public half of an Ed25519 or P-256 key is registered, and nothing else rides along (K6)", () => {
  const ed = generateKeyPairSync("ed25519");
  const kept = publicKeyOf({ ...ed.publicKey.export({ format: "jwk" }), kid: "mine", use: "sig", extra: "x" });
  assert.equal(kept.algorithm, "EdDSA");
  assert.deepEqual(Object.keys(kept.jwk).sort(), ["crv", "kty", "x"]);
  const ec = generateKeyPairSync("ec", { namedCurve: "P-256" });
  assert.deepEqual([publicKeyOf(ec.publicKey.export({ format: "jwk" })).algorithm, Object.keys(publicKeyOf(ec.publicKey.export({ format: "jwk" })).jwk).sort()], ["ES256", ["crv", "kty", "x", "y"]]);
  // A private key is refused and its owner told that it is spent; so is a symmetric key, another curve, RSA and what is no key.
  assert.match(refused(() => publicKeyOf(ed.privateKey.export({ format: "jwk" }))), /private key/);
  assert.match(refused(() => publicKeyOf({ kty: "oct", k: "c2VjcmV0" })), /private key/);
  assert.match(refused(() => publicKeyOf(generateKeyPairSync("ec", { namedCurve: "P-384" }).publicKey.export({ format: "jwk" }))), /Ed25519 key .* or a P-256 key/);
  assert.match(refused(() => publicKeyOf(generateKeyPairSync("rsa", { modulusLength: 2048 }).publicKey.export({ format: "jwk" }))), /Ed25519 key .* or a P-256 key/);
  assert.match(refused(() => publicKeyOf({ kty: "OKP", crv: "Ed25519", x: "AAAA" })), /not a valid public key/);
  for (const nothing of [undefined, null, "key", [], 7]) assert.match(refused(() => publicKeyOf(nothing)), /JSON Web Key/);
});

for (const kind of ["ed25519", "p256"] as const) {
  test(`${kind}: an assertion is taken when its key signed it for this account, this server and now (RFC 7523)`, () => {
    const mine = keyPair(kind);
    const other = keyPair(kind);
    const good = assertion(mine.privateKey, mine.algorithm, claims());
    assert.deepEqual(verifiedAssertion(good, CLIENT, AUDIENCES, [other.credential, mine.credential], NOW),
      { credential: mine.credential, id: "j-1", expiresAt: NOW + 60_000 });
    // The audience may be the issuer, alone or among others.
    assert.ok(verifiedAssertion(assertion(mine.privateKey, mine.algorithm, claims({ aud: ["https://other.example", AUDIENCES[0]] })), CLIENT, AUDIENCES, [mine.credential], NOW));
    // A key id narrows the keys tried to the credential it names.
    assert.ok(verifiedAssertion(assertion(mine.privateKey, mine.algorithm, claims(), { kid: mine.credential.id }), CLIENT, AUDIENCES, [mine.credential], NOW));
    assert.equal(verifiedAssertion(assertion(mine.privateKey, mine.algorithm, claims(), { kid: other.credential.id }), CLIENT, AUDIENCES, [mine.credential, other.credential], NOW), undefined);

    const refusedOnes: [string, string][] = [
      ["another key signed it", assertion(other.privateKey, other.algorithm, claims())],
      ["it is for another account", assertion(mine.privateKey, mine.algorithm, claims({ sub: "someone-else" }))],
      ["its issuer is not the account", assertion(mine.privateKey, mine.algorithm, claims({ iss: "https://issuer.example" }))],
      ["it is for another server", assertion(mine.privateKey, mine.algorithm, claims({ aud: "https://elsewhere.example/token" }))],
      ["it has run out", assertion(mine.privateKey, mine.algorithm, claims({ exp: NOW / 1000 - 60 }))],
      ["it is good for too long", assertion(mine.privateKey, mine.algorithm, claims({ exp: NOW / 1000 + 3600 }))],
      ["it is not good yet", assertion(mine.privateKey, mine.algorithm, claims({ nbf: NOW / 1000 + 120 }))],
      ["it was made in the future", assertion(mine.privateKey, mine.algorithm, claims({ iat: NOW / 1000 + 120 }))],
      ["it has no id", assertion(mine.privateKey, mine.algorithm, claims({ jti: undefined }))],
      ["it has no end", assertion(mine.privateKey, mine.algorithm, claims({ exp: undefined }))],
      ["it says it needs no signature", `${part({ alg: "none" })}.${part(claims())}.`],
      ["it names an algorithm the key is not for", `${part({ alg: mine.algorithm === "EdDSA" ? "ES256" : "EdDSA" })}.${good.split(".")[1]}.${good.split(".")[2]}`],
      ["it names a symmetric algorithm", `${part({ alg: "HS256" })}.${good.split(".")[1]}.${good.split(".")[2]}`],
      ["its claims were changed after signing", `${good.split(".")[0]}.${part(claims({ jti: "j-2" }))}.${good.split(".")[2]}`],
      ["it is not an assertion", "not.an.assertion"],
      ["it has two parts", good.split(".").slice(0, 2).join(".")],
    ];
    for (const [why, value] of refusedOnes) assert.equal(verifiedAssertion(value, CLIENT, AUDIENCES, [mine.credential], NOW), undefined, why);
    // A secret is no key: an account that has only secrets takes no assertion.
    assert.equal(verifiedAssertion(good, CLIENT, AUDIENCES, [{ ...mine.credential, kind: "secret", publicKey: undefined, secretHash: "00".repeat(32) }], NOW), undefined);
    assert.equal(verifiedAssertion(good, CLIENT, AUDIENCES, [], NOW), undefined);
  });
}

test("a client's id and secret are read from HTTP Basic as RFC 6749 encodes them (K6)", () => {
  const header = (id: string, secret: string) => `Basic ${Buffer.from(`${id}:${secret}`).toString("base64")}`;
  assert.deepEqual(basicCredentials(header("client-1", "ows_abc-DEF_123")), { id: "client-1", secret: "ows_abc-DEF_123" });
  // Each part is form-encoded, so a colon or a space inside one survives.
  assert.deepEqual(basicCredentials(header("a%3Ab", "s%20e+c%3Aret")), { id: "a:b", secret: "s e c:ret" });
  assert.deepEqual(basicCredentials(`basic ${Buffer.from("id:a:b").toString("base64")}`), { id: "id", secret: "a:b" });
  for (const nothing of [undefined, "", "Bearer abc", "Basic", "Basic !!!", header("", "secret"), `Basic ${Buffer.from("no-colon").toString("base64")}`, header("id", "%E0%A4%A")]) {
    assert.equal(basicCredentials(nothing), undefined, String(nothing));
  }
});
