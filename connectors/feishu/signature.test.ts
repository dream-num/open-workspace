import assert from "node:assert/strict";
import { test } from "node:test";
import type { PlatformDelivery } from "@open-workspace/core/chat-platform";
import { challenge, encrypted, mention, now, signature, signed, testSecret, verificationToken } from "./fixtures.ts";
import { validFeishuDelivery } from "./signature.ts";

const delivery = signed(JSON.stringify({ ...mention, note: "☃" }));

test("Feishu signs timestamp, nonce, Encrypt Key and the exact body, under either spelling of the header names", () => {
  const headers = Object.fromEntries(Object.entries(delivery.headers).map(([name, value]) => [name.toLowerCase(), value]));
  assert.equal(validFeishuDelivery(delivery, testSecret, now), true);
  assert.equal(validFeishuDelivery({ ...delivery, headers }, testSecret, now), true);
  const upper = { ...delivery.headers, "X-Lark-Signature": (delivery.headers["X-Lark-Signature"] as string).toUpperCase() };
  assert.equal(validFeishuDelivery({ ...delivery, headers: upper }, testSecret, now), true);
  assert.equal(validFeishuDelivery(delivery, `${verificationToken}:another key`, now), false);
  assert.equal(validFeishuDelivery({ ...delivery, rawBody: JSON.stringify(JSON.parse(delivery.rawBody), null, 1) }, testSecret, now), false);
  assert.equal(validFeishuDelivery({ ...delivery, headers: { ...delivery.headers, "X-Lark-Request-Nonce": "another" } }, testSecret, now), false);
});

test("the signature does not depend on the Verification Token, which only the address check reads", () => {
  assert.equal(validFeishuDelivery(delivery, "replaced-token:test encrypt key", now), true);
});

test("the injected clock includes both five-minute boundaries, for a timestamp in seconds or in milliseconds", () => {
  for (const difference of [-300_000, 0, 300_000]) assert.equal(validFeishuDelivery(delivery, testSecret, now + difference), true);
  for (const difference of [-300_001, 300_001]) assert.equal(validFeishuDelivery(delivery, testSecret, now + difference), false);
  const precise = signed("{}", String(now));
  assert.equal(validFeishuDelivery(precise, testSecret, now + 300_000), true);
  assert.equal(validFeishuDelivery(precise, testSecret, now + 300_001), false);
});

test("an event that is not signed is refused, even when the Encrypt Key opens it", () => {
  const rawBody = encrypted(JSON.stringify(mention));
  assert.equal(validFeishuDelivery({ headers: {}, rawBody }, testSecret, now), false);
  assert.equal(validFeishuDelivery({ headers: {}, rawBody: JSON.stringify(mention) }, testSecret, now), false);
  const plain = JSON.stringify(mention), timestamp = String(now / 1000);
  // A signed body is authentic whether or not it is encrypted.
  assert.equal(validFeishuDelivery({ headers: { "x-lark-request-timestamp": timestamp, "x-lark-request-nonce": "n", "x-lark-signature": signature(plain, timestamp, "n") }, rawBody: plain }, testSecret, now), true);
});

test("the address check is proved by the Encrypt Key and the Verification Token inside it, at any time", () => {
  assert.equal(validFeishuDelivery(challenge("test-challenge"), testSecret, now), true);
  assert.equal(validFeishuDelivery(challenge("test-challenge"), testSecret, now + 86_400_000), true);
  assert.equal(validFeishuDelivery(challenge("test-challenge", testSecret, "another-token"), testSecret, now), false);
  assert.equal(validFeishuDelivery(challenge("test-challenge", "test-verification-token:another key"), testSecret, now), false);
  // Sent in the clear, as Feishu does for an app without an Encrypt Key, it proves nothing.
  const clear = JSON.stringify({ challenge: "test-challenge", token: verificationToken, type: "url_verification" });
  assert.equal(validFeishuDelivery({ headers: {}, rawBody: clear }, testSecret, now), false);
  const untyped = encrypted(JSON.stringify({ challenge: "test-challenge", token: verificationToken }));
  assert.equal(validFeishuDelivery({ headers: {}, rawBody: untyped }, testSecret, now), false);
});

test("missing, malformed and ambiguous signature fields are refused", () => {
  for (const timestamp of ["", "not-a-time", "18e8", "1800000000.0", "-1800000000", "1".repeat(17)]) {
    assert.equal(validFeishuDelivery(signed("{}", timestamp), testSecret, now), false);
  }
  for (const name of Object.keys(delivery.headers)) {
    const value = delivery.headers[name] as string;
    const remaining = { ...delivery.headers };
    delete remaining[name];
    for (const headers of [remaining, { ...remaining, [name]: [value, value] }, { ...remaining, [name]: "" }, { ...delivery.headers, [name.toLowerCase()]: value }]) {
      assert.equal(validFeishuDelivery({ ...delivery, headers }, testSecret, now), false);
    }
    assert.equal(validFeishuDelivery({ ...delivery, headers: { ...remaining, [name]: [value] } }, testSecret, now), true);
  }
  for (const value of ["bad", "g".repeat(64), "0".repeat(63), "0".repeat(65), "sha256=" + "0".repeat(64)]) {
    assert.equal(validFeishuDelivery({ ...delivery, headers: { ...delivery.headers, "X-Lark-Signature": value } }, testSecret, now), false);
  }
  for (const malformed of [null, {}, { ...delivery, headers: null }, { ...delivery, rawBody: {} }]) {
    assert.equal(validFeishuDelivery(malformed as PlatformDelivery, testSecret, now), false);
  }
  for (const secret of ["", "test encrypt key", ":test encrypt key", "test-verification-token:"]) assert.equal(validFeishuDelivery(delivery, secret, now), false);
  assert.equal(validFeishuDelivery(delivery, testSecret, NaN), false);
});
