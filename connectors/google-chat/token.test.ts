import assert from "node:assert/strict";
import { test } from "node:test";
import { certificate, chatCertificates, claims, customerId, mention, now, otherKey, published, signed, signingKey, testCredentials, token } from "./fixtures.ts";
import { googleChatSigningKeys } from "./keys.ts";
import { googleChatKeyKnown, validGoogleChatDelivery } from "./token.ts";

function keysFrom(answers = published()) {
  assert.deepEqual(googleChatSigningKeys([]), { read: chatCertificates });
  const step = googleChatSigningKeys(answers);
  assert.ok("keys" in step);
  assert.equal(step.keepFor, 3600);
  return step.keys;
}
const keys = keysFrom();
const check = (delivery: ReturnType<typeof signed>, at = now, credentials: Record<string, string> = testCredentials, with_ = keys) =>
  validGoogleChatDelivery(delivery, credentials, at, with_);
const body = (at = now) => JSON.stringify({ eventTime: new Date(at).toISOString(), ...mention });
const withToken = (value: string, rawBody = body()) => ({ headers: { authorization: "Bearer " + value }, rawBody });

test("the certificates' address is the one Google's samples read, and the token verifies with five minutes of skew around its life", () => {
  assert.equal(chatCertificates, "https://www.googleapis.com/service_accounts/v1/metadata/x509/chat@system.gserviceaccount.com");
  assert.equal(check(signed(mention)), true);
  const { iat, exp } = claims();
  assert.equal(check(signed(mention), exp * 1000 + 300_000), true);
  assert.equal(check(signed(mention), exp * 1000 + 300_001), false);
  assert.equal(check(signed(mention), iat * 1000 - 300_000), true);
  assert.equal(check(signed(mention), iat * 1000 - 300_001), false);
  // Without an issue time or an expiry, or expiring a day or more ahead, as Google's library refuses.
  assert.equal(check(withToken(token(claims(now, { iat: undefined })))), false);
  assert.equal(check(withToken(token(claims(now, { exp: undefined })))), false);
  assert.equal(check(withToken(token(claims(now, { exp: Math.floor(now / 1000) + 86_400 })))), false);
});

test("a token of another issuer, for another project, or signed by another key is refused", () => {
  assert.equal(check(signed(mention, now, { iss: "https://accounts.google.com" })), false);
  assert.equal(check(signed(mention, now, { aud: "999999999999" })), false);
  assert.equal(check(signed(mention, now, { aud: Number(testCredentials.projectNumber) })), false);
  assert.equal(check(signed(mention, now, { aud: [testCredentials.projectNumber] })), false);
  assert.equal(check(signed(mention, now, {}, otherKey.privateKey)), false);
  assert.equal(check(withToken(token(claims(), signingKey.privateKey, { alg: "RS256", kid: "unknown" }))), false);
  assert.equal(check(withToken(token(claims(), signingKey.privateKey, { alg: "RS512", kid: "test-signing-key" }))), false);
  assert.equal(check(withToken(token(claims(), signingKey.privateKey, { alg: "RS256", kid: "test-signing-key", crit: ["exp"] }))), false);
  const unsigned = token(claims()).split(".").slice(0, 2).join(".") + ".";
  assert.equal(check(withToken(unsigned)), false);
  const none = Buffer.from(JSON.stringify({ alg: "none", kid: "test-signing-key" })).toString("base64url") + "." + token(claims()).split(".")[1] + ".AA";
  assert.equal(check(withToken(none)), false);
});

test("the token binds no body: the event's time must lie within its life, and a space of another customer is refused", () => {
  const life = (claims().exp - claims().iat) * 1000;
  const at = (offset: number) => ({ headers: signed(mention).headers, rawBody: body(now + offset) });
  assert.equal(check(at(-(life + 300_000))), true);
  assert.equal(check(at(-(life + 300_001))), false);
  assert.equal(check(at(life + 300_001)), false);
  assert.equal(check(signed({ ...mention, eventTime: "yesterday" })), false);
  assert.equal(check(signed({ ...mention, space: { ...mention.space, customer: "customers/C0other99" } })), false);
  assert.equal(check(signed({ ...mention, message: { ...mention.message, space: { name: mention.space.name, customer: "customers/C0other99" } } })), false);
  // A direct message names no customer, and is taken.
  const { customer: _customer, ...direct } = mention.space;
  assert.equal(check(signed({ ...mention, space: { ...direct, spaceType: "DIRECT_MESSAGE", singleUserBotDm: true } })), true);
  assert.equal(check({ ...signed(mention), rawBody: "not json" }), false);
});

test("the person and the sender must be of the installation's Google Workspace domain, in a space and in a direct message", () => {
  const { customer: _customer, ...direct } = mention.space;
  const dm = { ...direct, spaceType: "DIRECT_MESSAGE", singleUserBotDm: true };
  const elsewhere = { ...mention.user, domainId: "other-company" };
  // Another company's person in an external space of ours, and in a direct message with the app, where no customer is named.
  assert.equal(check(signed({ ...mention, space: { ...mention.space, externalUserAllowed: true }, user: elsewhere, message: { ...mention.message, sender: elsewhere } })), false);
  assert.equal(check(signed({ ...mention, space: dm, user: elsewhere, message: { ...mention.message, sender: elsewhere } })), false);
  // Someone with a personal Google account has no domain at all.
  const { domainId: _domain, ...personal } = mention.user;
  assert.equal(check(signed({ ...mention, space: dm, user: personal, message: { ...mention.message, sender: personal } })), false);
  // The event's user and the message's sender are both held to it.
  assert.equal(check(signed({ ...mention, message: { ...mention.message, sender: elsewhere } })), false);
  // A bot names no domain and is read as a bot.
  assert.equal(check(signed({ ...mention, user: { name: "users/9", type: "BOT" }, message: { ...mention.message, sender: { name: "users/9", type: "BOT" } } })), true);
  // Without the domain the installation serves, nothing verifies.
  assert.equal(check(signed(mention), now, { ...testCredentials, domainId: "" }), false);
  assert.equal(check(signed(mention), now, { ...testCredentials, domainId: "not a domain id" }), false);
});

test("the token must come once, as a Bearer token in the Authorization header", () => {
  const value = token(claims());
  assert.equal(check({ headers: { AUTHORIZATION: "bearer " + value }, rawBody: body() }), true);
  assert.equal(check({ headers: {}, rawBody: body() }), false);
  assert.equal(check({ headers: { authorization: value }, rawBody: body() }), false);
  assert.equal(check({ headers: { authorization: ["Bearer " + value, "Bearer " + value] }, rawBody: body() }), false);
  assert.equal(check({ headers: { authorization: "Bearer " + value, Authorization: "Bearer " + value }, rawBody: body() }), false);
});

test("missing or malformed credentials and missing keys verify nothing, and a refusal reads the keys again only for an unknown key", () => {
  assert.equal(check(signed(mention), now, { ...testCredentials, customerId: "" }), false);
  assert.equal(check(signed(mention), now, { ...testCredentials, customerId: "acme.example" }), false);
  assert.equal(check(signed(mention, now, { aud: "project-name" }), now, { ...testCredentials, projectNumber: "project-name" }), false);
  assert.equal(check(signed(mention), now, { customerId }), false);
  assert.equal(validGoogleChatDelivery(signed(mention), testCredentials, now), false);
  assert.equal(check(signed(mention), now, testCredentials, "{}"), false);
  assert.equal(googleChatKeyKnown(signed(mention), keys), true);
  assert.equal(googleChatKeyKnown(withToken(token(claims(), signingKey.privateKey, { alg: "RS256", kid: "unknown" })), keys), false);
  assert.equal(googleChatKeyKnown({ headers: {}, rawBody: "{}" }, keys), false);
});

test("only certificates in Google's form give keys, and what is kept is each public key alone", () => {
  for (const answer of [{ status: 500, body: published()[0].body }, { status: 200, body: "<html>" }, { status: 200, body: "{}" },
    { status: 200, body: JSON.stringify({ k: "not a certificate" }) }, { status: 200, body: JSON.stringify({ keys: [] }) }]) {
    assert.deepEqual(googleChatSigningKeys([answer]), { failed: "unknown" });
  }
  assert.deepEqual(googleChatSigningKeys([...published(), ...published()]), { failed: "unknown" });
  const step = googleChatSigningKeys(published({ first: certificate(), second: certificate(otherKey), broken: "-----BEGIN CERTIFICATE-----\nAA\n-----END CERTIFICATE-----" }));
  assert.ok("keys" in step);
  const kept = JSON.parse(step.keys);
  assert.equal(kept.issuer, "chat@system.gserviceaccount.com");
  assert.deepEqual(kept.keys.map((key: { kid: string }) => key.kid), ["first", "second"]);
  assert.deepEqual(Object.keys(kept.keys[0]).sort(), ["e", "kid", "n"]);
});
