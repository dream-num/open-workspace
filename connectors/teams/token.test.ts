import assert from "node:assert/strict";
import { test } from "node:test";
import { appId, botFrameworkMetadata, claims, keysUrl, mention, now, otherKey, published, signed, signingKey, testCredentials, token } from "./fixtures.ts";
import { teamsSigningKeys } from "./keys.ts";
import { teamsKeyKnown, validTeamsDelivery } from "./token.ts";

function keysFrom(answers = published()) {
  assert.deepEqual(teamsSigningKeys([]), { read: botFrameworkMetadata });
  assert.deepEqual(teamsSigningKeys(answers.slice(0, 1)), { read: keysUrl });
  const step = teamsSigningKeys(answers);
  assert.ok("keys" in step);
  assert.equal(step.keepFor, 86_400);
  return step.keys;
}
const keys = keysFrom();
const check = (delivery: ReturnType<typeof signed>, at = now, credentials: Record<string, string> = testCredentials, with_ = keys) =>
  validTeamsDelivery(delivery, credentials, at, with_);
const withToken = (value: string, rawBody = JSON.stringify(mention)) => ({ headers: { authorization: "Bearer " + value }, rawBody });

test("the Bot Connector service's token verifies, and only within its time with five minutes of skew", () => {
  assert.equal(check(signed(mention)), true);
  const exp = claims().exp * 1000;
  assert.equal(check(signed(mention), exp + 300_000), true);
  assert.equal(check(signed(mention), exp + 300_001), false);
  const nbf = claims().nbf * 1000;
  assert.equal(check(signed(mention), nbf - 300_000), true);
  assert.equal(check(signed(mention), nbf - 300_001), false);
  assert.equal(check(withToken(token(claims(now, { exp: undefined })))), false);
});

test("a token of another issuer, for another app, or signed by another key is refused", () => {
  assert.equal(check(signed(mention, now, { iss: "https://sts.windows.net/00000000-0000-4000-8000-000000000000/" })), false);
  assert.equal(check(signed(mention, now, { aud: "00000000-0000-4000-8000-0000000000ff" })), false);
  assert.equal(check(signed(mention, now, { aud: [appId] })), false);
  assert.equal(check(signed(mention, now, {}, otherKey.privateKey)), false);
  // Under a key id that was not published, with another algorithm, or unsigned.
  assert.equal(check(withToken(token(claims(), signingKey.privateKey, { alg: "RS256", kid: "unknown" }))), false);
  assert.equal(check(withToken(token(claims(), signingKey.privateKey, { alg: "RS512", kid: "test-signing-key" }))), false);
  const unsigned = token(claims()).split(".").slice(0, 2).join(".") + ".";
  assert.equal(check(withToken(unsigned)), false);
  const none = Buffer.from(JSON.stringify({ alg: "none", kid: "test-signing-key" })).toString("base64url") + "." + token(claims()).split(".")[1] + ".AA";
  assert.equal(check(withToken(none)), false);
});

test("the activity's own time must lie within the token's life of now, and a header with `crit` is refused", () => {
  const at = (ms: number) => ({ ...mention, timestamp: new Date(now + ms).toISOString() });
  const life = (claims().exp - claims().nbf) * 1000;
  assert.equal(check(signed(at(-(life + 300_000)))), true);
  assert.equal(check(signed(at(-(life + 300_001)))), false);
  assert.equal(check(signed(at(life + 300_001))), false);
  assert.equal(check(signed({ ...mention, timestamp: "yesterday" })), false);
  assert.equal(check(withToken(token(claims(), signingKey.privateKey, { alg: "RS256", kid: "test-signing-key", crit: ["exp"] }))), false);
});

test("a key that does not endorse Teams is a refusal of its own, and only GUIDs are an app's and a tenant's ids", () => {
  assert.equal(check(signed(mention), now, testCredentials, keysFrom(published(["webchat"]))), "forbidden");
  assert.equal(check(signed(mention, now, { aud: "not-a-guid" }), now, { ...testCredentials, appId: "not-a-guid" }), false);
  assert.equal(check(signed(mention), now, { ...testCredentials, tenantId: "contoso.example" }), false);
  // Whether the keys hold the token's key decides whether a refusal reads them again.
  assert.equal(teamsKeyKnown(signed(mention), keys), true);
  assert.equal(teamsKeyKnown(withToken(token(claims(), signingKey.privateKey, { alg: "RS256", kid: "unknown" })), keys), false);
  assert.equal(teamsKeyKnown({ headers: {}, rawBody: "{}" }, keys), false);
});

test("the token must come once, as a Bearer token in the Authorization header", () => {
  const value = token(claims());
  assert.equal(check({ headers: { AUTHORIZATION: "bearer " + value }, rawBody: JSON.stringify(mention) }), true);
  assert.equal(check({ headers: {}, rawBody: JSON.stringify(mention) }), false);
  assert.equal(check({ headers: { authorization: value }, rawBody: JSON.stringify(mention) }), false);
  assert.equal(check({ headers: { authorization: ["Bearer " + value, "Bearer " + value] }, rawBody: JSON.stringify(mention) }), false);
  assert.equal(check({ headers: { authorization: "Bearer " + value, Authorization: "Bearer " + value }, rawBody: JSON.stringify(mention) }), false);
});

test("the service address must be the token's and one of Microsoft's, and the key must endorse Teams", () => {
  const elsewhere = { ...mention, serviceUrl: "https://smba.trafficmanager.net/emea/" };
  assert.equal(check({ ...signed(mention), rawBody: JSON.stringify(elsewhere) }), false);
  // Signed for an address that is not Microsoft's, the body agreeing: still refused, since replies would go there.
  for (const serviceUrl of ["https://attacker.example.test/", "http://smba.trafficmanager.net/amer/", "https://smba.trafficmanager.net:8443/amer/",
    "https://smba.trafficmanager.net/amer/?x=1", "https://user@smba.trafficmanager.net/amer/"]) {
    assert.equal(check(signed({ ...mention, serviceUrl }, now, { serviceUrl })), false, serviceUrl);
  }
  assert.equal(check(signed(mention, now, { serviceUrl: undefined })), false);
  // An activity of another channel.
  assert.equal(check(signed({ ...mention, channelId: "webchat" })), false);
});

test("an activity of another tenant than the installation's is refused, and missing credentials or keys verify nothing", () => {
  assert.equal(check(signed({ ...mention, channelData: { ...mention.channelData, tenant: { id: "00000000-0000-4000-8000-0000000000ee" } } })), false);
  assert.equal(check(signed({ ...mention, channelData: { ...mention.channelData, tenant: { id: testCredentials.tenantId.toUpperCase() } } })), true);
  assert.equal(check(signed(mention), now, { appId }), false);
  assert.equal(check(signed(mention), now, { tenantId: testCredentials.tenantId }), false);
  assert.equal(validTeamsDelivery(signed(mention), testCredentials, now), false);
  assert.equal(check(signed(mention), now, testCredentials, "{}"), false);
  assert.equal(check({ ...signed(mention), rawBody: "not json" }), false);
});

test("only the Bot Framework's own documents give keys", () => {
  const [metadata, keySet] = published();
  const changed = (value: object) => ({ status: 200, body: JSON.stringify({ ...JSON.parse(metadata.body), ...value }) });
  for (const answer of [changed({ issuer: "https://login.microsoftonline.com/common/v2.0" }), changed({ jwks_uri: "https://keys.example.test/keys" }),
    changed({ jwks_uri: "http://login.botframework.com/v1/.well-known/keys" }), changed({ id_token_signing_alg_values_supported: ["HS256"] }),
    { status: 500, body: metadata.body }, { status: 200, body: "<html>" }]) {
    assert.deepEqual(teamsSigningKeys([answer]), { failed: "unknown" });
  }
  assert.deepEqual(teamsSigningKeys([metadata, { status: 200, body: JSON.stringify({ keys: [] }) }]), { failed: "unknown" });
  assert.deepEqual(teamsSigningKeys([metadata, { status: 200, body: JSON.stringify({ keys: [{ kty: "EC", kid: "x", crv: "P-256" }] }) }]), { failed: "unknown" });
  assert.deepEqual(teamsSigningKeys([metadata, keySet, keySet]), { failed: "unknown" });
  // What is kept is what verifying needs: no certificate chain, each key with the channels it endorses.
  const step = teamsSigningKeys([metadata, keySet]);
  assert.ok("keys" in step);
  const kept = JSON.parse(step.keys);
  assert.deepEqual(Object.keys(kept.keys[0]).sort(), ["e", "endorsements", "kid", "n"]);
  assert.deepEqual(kept.keys[0].endorsements, ["msteams"]);
});
