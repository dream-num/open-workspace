import assert from "node:assert/strict";
import { test } from "node:test";
import type { PlatformDelivery } from "@open-workspace/core/chat-platform";
import { now, signed, testSecret } from "./fixtures.ts";
import { validSlackSignature } from "./signature.ts";

const keys = { signingSecret: testSecret };
const delivery = signed('{ "text": "\u2603" }\n');

test("Slack signs the exact UTF-8 body, with either spelling of the header names", () => {
  const headers = Object.fromEntries(Object.entries(delivery.headers).map(([name, value]) => [name.toUpperCase(), value]));
  assert.equal(validSlackSignature({ ...delivery, headers }, keys, now), true);
  assert.equal(validSlackSignature(delivery, { signingSecret: "test-other-secret" }, now), false);
  assert.equal(validSlackSignature({ ...delivery, rawBody: JSON.stringify(JSON.parse(delivery.rawBody)) }, keys, now), false);
});

test("the injected clock includes both five-minute boundaries", () => {
  for (const difference of [-300_000, 0, 300_000]) assert.equal(validSlackSignature(delivery, keys, now + difference), true);
  for (const difference of [-300_001, 300_001]) assert.equal(validSlackSignature(delivery, keys, now + difference), false);
});

test("missing, malformed and ambiguous signature fields are refused", () => {
  for (const timestamp of ["", "not-a-time", "18e8", "1800000000.0", "-1800000000"]) {
    assert.equal(validSlackSignature(signed(delivery.rawBody, timestamp), keys, now), false);
  }
  for (const name of Object.keys(delivery.headers)) {
    const value = delivery.headers[name] as string;
    const remaining = { ...delivery.headers };
    delete remaining[name];
    for (const headers of [remaining, { ...remaining, [name]: [value, value] }, { ...delivery.headers, [name.toLowerCase()]: value }]) {
      assert.equal(validSlackSignature({ ...delivery, headers }, keys, now), false);
    }
    assert.equal(validSlackSignature({ ...delivery, headers: { ...remaining, [name]: [value] } }, keys, now), true);
  }
  for (const signature of ["v0=bad", "v0=" + "g".repeat(64), "v1=" + "0".repeat(64), "v0=" + "0".repeat(65)]) {
    assert.equal(validSlackSignature({ ...delivery, headers: { ...delivery.headers, "X-Slack-Signature": signature } }, keys, now), false);
  }
  for (const malformed of [null, {}, { ...delivery, headers: null }, { ...delivery, rawBody: {} }]) {
    assert.equal(validSlackSignature(malformed as PlatformDelivery, keys, now), false);
  }
  for (const other of [{ signingSecret: "" }, {}, { botToken: testSecret }] as Record<string, string>[]) assert.equal(validSlackSignature(delivery, other, now), false);
  assert.equal(validSlackSignature(delivery, keys, NaN), false);
});
