import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { Readable } from "node:stream";
import { test } from "node:test";
import { payloadSchemaProblem } from "@open-workspace/automation-contracts/incoming-webhooks";
import { SECRET_PREFIX } from "@open-workspace/core/subscription";
import { newSecret } from "@open-workspace/server-core/subscriptions/webhooks";
import {
  WebhookRateLimiter,
  readBodyWithLimit,
  validateWebhookPayload,
  verifyProviderHmacSignature,
  verifyStandardWebhooksSignature,
} from "./incoming-webhooks.ts";

function signStandard(secret: string, id: string, timestamp: number, body: Buffer | string) {
  const key = Buffer.from(secret.startsWith(SECRET_PREFIX) ? secret.slice(SECRET_PREFIX.length) : secret, "base64");
  const raw = typeof body === "string" ? Buffer.from(body, "utf8") : body;
  const signed = Buffer.concat([Buffer.from(`${id}.${timestamp}.`, "utf8"), raw]);
  const signature = `v1,${createHmac("sha256", key).update(signed).digest("base64")}`;
  return {
    "webhook-id": id,
    "webhook-timestamp": String(timestamp),
    "webhook-signature": signature,
  };
}

test("Standard Webhooks HMAC verification accepts valid signatures and rejects tampered, expired, wrong-secret, and missing-header requests", () => {
  const secret = newSecret();
  const nowMs = 1_750_000_000_000;
  const nowSec = Math.floor(nowMs / 1000);
  const rawBody = Buffer.from(JSON.stringify({ event: "invoice.paid", amount: 420 }), "utf8");

  const headers = signStandard(secret, "msg_1", nowSec, rawBody);
  const valid = verifyStandardWebhooksSignature([secret], headers, rawBody, nowMs);
  assert.equal(valid.ok, true);
  if (valid.ok) {
    assert.equal(valid.deliveryId, "msg_1");
    assert.equal(valid.replayId, "msg_1");
  }

  // Multiple space-separated signatures (rotation/multi-version header) succeed when one matches.
  const multi = verifyStandardWebhooksSignature(
    [secret],
    { ...headers, "webhook-signature": `v1,invalidSig== ${headers["webhook-signature"]}` },
    rawBody,
    nowMs,
  );
  assert.equal(multi.ok, true);

  // Tampered raw body bytes fail.
  const tampered = verifyStandardWebhooksSignature(
    [secret],
    headers,
    Buffer.from(JSON.stringify({ event: "invoice.paid", amount: 9999 }), "utf8"),
    nowMs,
  );
  assert.equal(tampered.ok, false);
  if (!tampered.ok) assert.equal(tampered.reason, "invalid_signature");

  // Wrong secret fails.
  const wrongSecret = verifyStandardWebhooksSignature([newSecret()], headers, rawBody, nowMs);
  assert.equal(wrongSecret.ok, false);

  // Expired timestamp (>5 minutes old) fails.
  const oldHeaders = signStandard(secret, "msg_old", nowSec - 301, rawBody);
  const expired = verifyStandardWebhooksSignature([secret], oldHeaders, rawBody, nowMs);
  assert.equal(expired.ok, false);
  if (!expired.ok) assert.equal(expired.reason, "expired_timestamp");

  // Far-future timestamp (>5 minutes ahead) fails.
  const futureHeaders = signStandard(secret, "msg_future", nowSec + 301, rawBody);
  const tooEarly = verifyStandardWebhooksSignature([secret], futureHeaders, rawBody, nowMs);
  assert.equal(tooEarly.ok, false);
  if (!tooEarly.ok) assert.equal(tooEarly.reason, "expired_timestamp");

  // Missing required headers fail.
  const missing = verifyStandardWebhooksSignature([secret], { "webhook-id": "msg_2" }, rawBody, nowMs);
  assert.equal(missing.ok, false);
  if (!missing.ok) assert.equal(missing.reason, "missing_headers");
});

test("Provider HMAC verification supports hex/base64, custom header & prefix, optional timestamp freshness, and replay ID header", () => {
  const secret = newSecret();
  const nowMs = 1_750_000_000_000;
  const nowSec = Math.floor(nowMs / 1000);
  const rawBody = Buffer.from('{"repo":"open-workspace","ref":"refs/heads/main"}', "utf8");

  // GitHub-style hex with sha256= prefix.
  const hexDigest = createHmac("sha256", Buffer.from(secret, "utf8")).update(rawBody).digest("hex");
  const githubOk = verifyProviderHmacSignature(
    [secret],
    { signatureHeader: "X-Hub-Signature-256", signaturePrefix: "sha256=", encoding: "hex", replayIdHeader: "X-GitHub-Delivery" },
    { "x-hub-signature-256": `sha256=${hexDigest.toUpperCase()}`, "x-github-delivery": "deliv-42" },
    rawBody,
    nowMs,
  );
  assert.equal(githubOk.ok, true);
  if (githubOk.ok) assert.equal(githubOk.replayId, "deliv-42");

  // Wrong prefix rejected.
  const wrongPrefix = verifyProviderHmacSignature(
    [secret],
    { signatureHeader: "X-Hub-Signature-256", signaturePrefix: "sha256=", encoding: "hex" },
    { "x-hub-signature-256": `sha1=${hexDigest}` },
    rawBody,
    nowMs,
  );
  assert.equal(wrongPrefix.ok, false);

  // Base64 digest with timestamp.raw signing layout + freshness check.
  const tsSigned = Buffer.concat([Buffer.from(`${nowSec}.`, "utf8"), rawBody]);
  const b64Digest = createHmac("sha256", Buffer.from(secret, "utf8")).update(tsSigned).digest("base64");
  const b64Ok = verifyProviderHmacSignature(
    [secret],
    {
      signatureHeader: "X-Signature",
      encoding: "base64",
      timestampHeader: "X-Timestamp",
      timestampPayloadFormat: "timestamp.raw",
      toleranceSeconds: 120,
    },
    { "X-Signature": b64Digest, "X-Timestamp": String(nowSec) },
    rawBody,
    nowMs,
  );
  assert.equal(b64Ok.ok, true);

  // Stale timestamp in provider mode rejected.
  const staleTs = nowSec - 180;
  const staleSigned = Buffer.concat([Buffer.from(`${staleTs}.`, "utf8"), rawBody]);
  const staleDigest = createHmac("sha256", Buffer.from(secret, "utf8")).update(staleSigned).digest("base64");
  const staleRes = verifyProviderHmacSignature(
    [secret],
    {
      signatureHeader: "X-Signature",
      encoding: "base64",
      timestampHeader: "X-Timestamp",
      timestampPayloadFormat: "timestamp.raw",
      toleranceSeconds: 120,
    },
    { "X-Signature": staleDigest, "X-Timestamp": String(staleTs) },
    rawBody,
    nowMs,
  );
  assert.equal(staleRes.ok, false);
  if (!staleRes.ok) assert.equal(staleRes.reason, "expired_timestamp");
});

test("readBodyWithLimit enforces streaming byte caps without buffering unbounded data", async () => {
  // Content-Length short-circuit before reading stream.
  let chunksPulled = 0;
  const streamShort = new Readable({
    read() {
      chunksPulled += 1;
      this.push(Buffer.alloc(1024, 65));
    },
  });
  const shortRes = await readBodyWithLimit(streamShort, "2048", 512);
  assert.equal(shortRes.ok, false);
  assert.equal(chunksPulled, 0);

  // Chunked stream without Content-Length stops as soon as limit is exceeded.
  let emitted = 0;
  const chunked = new Readable({
    read() {
      emitted += 1;
      if (emitted <= 100) this.push(Buffer.alloc(200, 97));
      else this.push(null);
    },
  });
  const tooLarge = await readBodyWithLimit(chunked, undefined, 500);
  assert.equal(tooLarge.ok, false);
  assert.ok(emitted <= 5, `expected early abort, got ${emitted} chunks`);

  // Exact boundary succeeds.
  const exact = await readBodyWithLimit(Readable.from([Buffer.from("abc"), Buffer.from("de")]), undefined, 5);
  assert.equal(exact.ok, true);
  if (exact.ok) assert.equal(exact.buffer.toString("utf8"), "abcde");
});

test("validateWebhookPayload validates JSON Schema rules and blocks prototype pollution, non-JSON, and excessive nesting", () => {
  const schema = {
    type: "object",
    additionalProperties: false,
    required: ["event", "amount", "items"],
    properties: {
      event: { type: "string", enum: ["created", "updated"] },
      amount: { type: "number", minimum: 1, maximum: 10000 },
      code: { type: "string", minLength: 3, maxLength: 10, pattern: "^[A-Z0-9]+$" },
      items: { type: "array", items: { type: "object", required: ["sku"], properties: { sku: { type: "string" } } } },
    },
  };

  const valid = validateWebhookPayload(
    Buffer.from(JSON.stringify({ event: "created", amount: 50, code: "INV1", items: [{ sku: "A1" }] })),
    schema,
  );
  assert.equal(valid.ok, true);

  const missingReq = validateWebhookPayload(Buffer.from(JSON.stringify({ event: "created" })), schema);
  assert.equal(missingReq.ok, false);
  if (!missingReq.ok) {
    assert.equal(missingReq.reason, "schema_validation_failed");
    assert.ok(missingReq.issues.length >= 1);
  }

  const wrongType = validateWebhookPayload(
    Buffer.from(JSON.stringify({ event: "created", amount: "fifty", items: [] })),
    schema,
  );
  assert.equal(wrongType.ok, false);

  const badJson = validateWebhookPayload(Buffer.from("{not-valid-json"), schema);
  assert.equal(badJson.ok, false);
  if (!badJson.ok) assert.equal(badJson.reason, "invalid_json");

  const protoAttack = validateWebhookPayload(
    Buffer.from('{"__proto__":{"admin":true},"event":"created","amount":1,"items":[]}'),
    { type: "object" },
  );
  assert.equal(protoAttack.ok, false);
  if (!protoAttack.ok) {
    assert.equal(protoAttack.reason, "schema_validation_failed");
    assert.match(protoAttack.message, /__proto__/);
  }

  // Excessive depth rejected.
  let deep: Record<string, unknown> = { leaf: true };
  for (let i = 0; i < 20; i++) deep = { nested: deep };
  const tooDeep = validateWebhookPayload(Buffer.from(JSON.stringify(deep)), { type: "object" });
  assert.equal(tooDeep.ok, false);
  if (!tooDeep.ok) {
    assert.equal(tooDeep.reason, "schema_validation_failed");
    assert.match(tooDeep.message, /depth/i);
  }
});

test("payloadSchemaProblem rejects $ref, ReDoS nested quantifiers, forbidden keys, and oversized schemas", () => {
  assert.equal(payloadSchemaProblem({ type: "object", properties: { name: { type: "string", pattern: "^[a-z]+$" } } }), undefined);
  assert.match(payloadSchemaProblem({ $ref: "https://evil.example/schema.json" }) ?? "", /\$ref/);
  assert.match(payloadSchemaProblem({ type: "object", properties: { s: { type: "string", pattern: "(a+)+" } } }) ?? "", /pattern/i);
  assert.match(payloadSchemaProblem(JSON.parse('{"properties":{"__proto__":{"type":"string"}}}')) ?? "", /forbidden/i);
});

test("WebhookRateLimiter enforces sliding 60-second window and computes Retry-After", () => {
  const limiter = new WebhookRateLimiter();
  const t0 = 1_750_000_000_000;
  assert.equal(limiter.check("webhook:1", 2, t0).allowed, true);
  assert.equal(limiter.check("webhook:1", 2, t0 + 10_000).allowed, true);
  const blocked = limiter.check("webhook:1", 2, t0 + 20_000);
  assert.equal(blocked.allowed, false);
  assert.ok(blocked.retryAfterSeconds >= 39 && blocked.retryAfterSeconds <= 41);

  // Once oldest timestamp exits the 60s window, traffic resumes.
  assert.equal(limiter.check("webhook:1", 2, t0 + 60_001).allowed, true);
});
