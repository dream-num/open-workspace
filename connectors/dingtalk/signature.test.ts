import assert from "node:assert/strict";
import { test } from "node:test";
import { clientSecret, message, now, respelled, signed, testCredentials } from "./fixtures.ts";
import { dingtalkSign, dingtalkSignatureId, signatureWindow, validDingtalkDelivery } from "./signature.ts";

test("the signature follows the steps of DingTalk's example", () => {
  // The inputs of the Java example on DingTalk's page on receiving messages. The page prints no result, so this pins
  // the value its steps give: HMAC-SHA256 keyed with the secret over "timestamp\nsecret", in Base64.
  assert.equal(dingtalkSign("1577262236757", "this is a secret"), "DJrE6qdyVGCQz9z5r2MDuNcNAhwYnuAkyj13cx169CA=");
});

test("a delivery verifies by its time and the client secret, within an hour either way", () => {
  const body = message();
  assert.ok(validDingtalkDelivery(signed(body), testCredentials, now));
  for (const at of [now - signatureWindow, now + signatureWindow]) assert.ok(validDingtalkDelivery(signed(body, String(at)), testCredentials, now));
  for (const at of [now - signatureWindow - 1, now + signatureWindow + 1]) assert.equal(validDingtalkDelivery(signed(body, String(at)), testCredentials, now), false);
  assert.equal(validDingtalkDelivery(signed(body, String(now), "test-other-secret"), testCredentials, now), false);
  // Without the client secret nothing verifies.
  assert.equal(validDingtalkDelivery(signed(body), { clientId: "dingtestclient" }, now), false);
});

test("header names are matched in any case, once each, and malformed values are refused", () => {
  const good = signed(message());
  const { timestamp, sign } = good.headers as Record<string, string>;
  assert.ok(validDingtalkDelivery({ headers: { Timestamp: timestamp, SIGN: sign }, rawBody: good.rawBody }, testCredentials, now));
  for (const headers of [
    { timestamp }, { sign }, { timestamp: [timestamp, timestamp], sign }, { timestamp, sign, Sign: sign },
    { timestamp: String(now / 1000), sign: dingtalkSign(String(now / 1000), clientSecret) },
    { timestamp: timestamp + ".0", sign }, { timestamp, sign: encodeURIComponent(sign) + "%" }, { timestamp, sign: sign.slice(1) },
  ]) assert.equal(validDingtalkDelivery({ headers, rawBody: good.rawBody }, testCredentials, now), false, JSON.stringify(headers));
  assert.equal(validDingtalkDelivery({ headers: good.headers } as never, testCredentials, now), false);
  assert.equal(validDingtalkDelivery(good, testCredentials, Number.NaN), false);
});

test("the signature covers the time alone, so its id is what the caller takes once", () => {
  const first = signed(message()), changed = { ...first, rawBody: message({ text: { content: "something else" } }) };
  // DingTalk's signature does not cover the body: a changed body verifies, and carries the signature that was taken.
  assert.ok(validDingtalkDelivery(changed, testCredentials, now));
  assert.equal(dingtalkSignatureId(changed), dingtalkSignatureId(first));
  assert.notEqual(dingtalkSignatureId(signed(message(), String(now + 1))), dingtalkSignatureId(first));
  assert.equal(dingtalkSignatureId({ headers: {}, rawBody: first.rawBody }), undefined);
});

test("a signature has one spelling, and its id is made of what it decodes to", () => {
  const good = signed(message());
  const sign = String((good.headers as Record<string, string>).sign);
  for (const bits of [1, 2, 3] as const) {
    // A decoder ignores the last character's two unused bits, so these decode to the same bytes as the signature.
    const other = respelled(sign, bits);
    assert.notEqual(other, sign);
    assert.deepEqual(Buffer.from(other, "base64"), Buffer.from(sign, "base64"));
    const delivery = { headers: { ...good.headers, sign: other }, rawBody: message({ msgId: "msgrespelled" }) };
    assert.equal(validDingtalkDelivery(delivery, testCredentials, now), false, other);
    // It is no signature, so there is nothing to take; the id of the one spelling is made of the decoded bytes.
    assert.equal(dingtalkSignatureId(delivery), undefined);
  }
  assert.equal(dingtalkSignatureId(good), String(now) + "\n" + Buffer.from(sign, "base64").toString("hex"));
});
