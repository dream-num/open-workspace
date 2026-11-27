import assert from "node:assert/strict";
import { test } from "node:test";
import type { PlatformDelivery } from "@open-workspace/core/chat-platform";
import { challenge, encrypted, encryptKey, mention, now, signature, signed, testCredentials, verificationToken } from "./fixtures.ts";
import { validFeishuDelivery } from "./signature.ts";

const keys = { verificationToken, encryptKey };
const delivery = signed(JSON.stringify({ ...mention, note: "☃" }));

test("Feishu signs timestamp, nonce, Encrypt Key and the exact body, under either spelling of the header names", () => {
  const headers = Object.fromEntries(Object.entries(delivery.headers).map(([name, value]) => [name.toLowerCase(), value]));
  assert.equal(validFeishuDelivery(delivery, keys, now), true);
  assert.equal(validFeishuDelivery({ ...delivery, headers }, keys, now), true);
  const upper = { ...delivery.headers, "X-Lark-Signature": (delivery.headers["X-Lark-Signature"] as string).toUpperCase() };
  assert.equal(validFeishuDelivery({ ...delivery, headers: upper }, keys, now), true);
  assert.equal(validFeishuDelivery(delivery, { ...keys, encryptKey: "another key" }, now), false);
  assert.equal(validFeishuDelivery({ ...delivery, rawBody: JSON.stringify(JSON.parse(delivery.rawBody), null, 1) }, keys, now), false);
  assert.equal(validFeishuDelivery({ ...delivery, headers: { ...delivery.headers, "X-Lark-Request-Nonce": "another" } }, keys, now), false);
});

test("the signature rests on the Encrypt Key alone: not on the Verification Token, and not on what requests are sent with", () => {
  assert.equal(validFeishuDelivery(delivery, { ...keys, verificationToken: "replaced-token" }, now), true);
  assert.equal(validFeishuDelivery(delivery, { encryptKey }, now), true);
  assert.equal(validFeishuDelivery(delivery, testCredentials, now), true);
});

test("the injected clock includes both five-minute boundaries, for a timestamp in seconds or in milliseconds", () => {
  for (const difference of [-300_000, 0, 300_000]) assert.equal(validFeishuDelivery(delivery, keys, now + difference), true);
  for (const difference of [-300_001, 300_001]) assert.equal(validFeishuDelivery(delivery, keys, now + difference), false);
  const precise = signed("{}", String(now));
  assert.equal(validFeishuDelivery(precise, keys, now + 300_000), true);
  assert.equal(validFeishuDelivery(precise, keys, now + 300_001), false);
});

test("an event that is not signed is refused, even when the Encrypt Key opens it", () => {
  const rawBody = encrypted(JSON.stringify(mention));
  assert.equal(validFeishuDelivery({ headers: {}, rawBody }, keys, now), false);
  assert.equal(validFeishuDelivery({ headers: {}, rawBody: JSON.stringify(mention) }, keys, now), false);
  const plain = JSON.stringify(mention), timestamp = String(now / 1000);
  // A signed body is authentic whether or not it is encrypted.
  assert.equal(validFeishuDelivery({ headers: { "x-lark-request-timestamp": timestamp, "x-lark-request-nonce": "n", "x-lark-signature": signature(plain, timestamp, "n") }, rawBody: plain }, keys, now), true);
});

test("the address check is proved by the Encrypt Key and the Verification Token inside it, at any time", () => {
  assert.equal(validFeishuDelivery(challenge("test-challenge"), keys, now), true);
  assert.equal(validFeishuDelivery(challenge("test-challenge"), keys, now + 86_400_000), true);
  assert.equal(validFeishuDelivery(challenge("test-challenge", encryptKey, "another-token"), keys, now), false);
  assert.equal(validFeishuDelivery(challenge("test-challenge", "another key"), keys, now), false);
  assert.equal(validFeishuDelivery(challenge("test-challenge"), { encryptKey }, now), false);
  // Sent in the clear, as Feishu does for an app without an Encrypt Key, it proves nothing.
  const clear = JSON.stringify({ challenge: "test-challenge", token: verificationToken, type: "url_verification" });
  assert.equal(validFeishuDelivery({ headers: {}, rawBody: clear }, keys, now), false);
  const untyped = encrypted(JSON.stringify({ challenge: "test-challenge", token: verificationToken }));
  assert.equal(validFeishuDelivery({ headers: {}, rawBody: untyped }, keys, now), false);
});

test("missing, malformed and ambiguous signature fields are refused", () => {
  for (const timestamp of ["", "not-a-time", "18e8", "1800000000.0", "-1800000000", "1".repeat(17)]) {
    assert.equal(validFeishuDelivery(signed("{}", timestamp), keys, now), false);
  }
  for (const name of Object.keys(delivery.headers)) {
    const value = delivery.headers[name] as string;
    const remaining = { ...delivery.headers };
    delete remaining[name];
    for (const headers of [remaining, { ...remaining, [name]: [value, value] }, { ...remaining, [name]: "" }, { ...delivery.headers, [name.toLowerCase()]: value }]) {
      assert.equal(validFeishuDelivery({ ...delivery, headers }, keys, now), false);
    }
    assert.equal(validFeishuDelivery({ ...delivery, headers: { ...remaining, [name]: [value] } }, keys, now), true);
  }
  for (const value of ["bad", "g".repeat(64), "0".repeat(63), "0".repeat(65), "sha256=" + "0".repeat(64)]) {
    assert.equal(validFeishuDelivery({ ...delivery, headers: { ...delivery.headers, "X-Lark-Signature": value } }, keys, now), false);
  }
  for (const malformed of [null, {}, { ...delivery, headers: null }, { ...delivery, rawBody: {} }]) {
    assert.equal(validFeishuDelivery(malformed as PlatformDelivery, keys, now), false);
  }
  for (const other of [{}, { verificationToken }, { encryptKey: "" }, { appId: encryptKey, appSecret: encryptKey }] as Record<string, string>[]) assert.equal(validFeishuDelivery(delivery, other, now), false);
  assert.equal(validFeishuDelivery(delivery, keys, NaN), false);
});
