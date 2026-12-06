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
  resolveWebhookClientIp,
  validateWebhookPayload,
  verifyProviderHmacSignature,
  verifyStandardWebhooksSignature,
} from "./incoming-webhooks.ts";
import { parseTrustedProxies } from "@open-workspace/server-core/transport";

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

  // Finding #10: leading-zero timestamps and excessive signature candidates (>16) are rejected.
  const leadingZero = verifyStandardWebhooksSignature(
    [secret],
    { ...headers, "webhook-timestamp": `0${nowSec}` },
    rawBody,
    nowMs,
  );
  assert.equal(leadingZero.ok, false);
  if (!leadingZero.ok) assert.equal(leadingZero.reason, "expired_timestamp");

  const tooManyCandidates = verifyStandardWebhooksSignature(
    [secret],
    { ...headers, "webhook-signature": `${Array.from({ length: 16 }, () => "v1,AAAA").join(" ")} ${headers["webhook-signature"]}` },
    rawBody,
    nowMs,
  );
  assert.equal(tooManyCandidates.ok, false);
  if (!tooManyCandidates.ok) assert.equal(tooManyCandidates.reason, "invalid_signature");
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

  // Finding #5: when replayIdHeader is configured, missing/empty replay ID is rejected (401).
  const missingReplay = verifyProviderHmacSignature(
    [secret],
    { signatureHeader: "X-Hub-Signature-256", signaturePrefix: "sha256=", encoding: "hex", replayIdHeader: "X-GitHub-Delivery" },
    { "x-hub-signature-256": `sha256=${hexDigest}` },
    rawBody,
    nowMs,
  );
  assert.equal(missingReplay.ok, false);
  if (!missingReplay.ok) assert.equal(missingReplay.reason, "missing_replay_id");

  // Finding #5: when timestampHeader is configured without timestampPayloadFormat, default is "timestamp.raw".
  const defaultTsFormatOk = verifyProviderHmacSignature(
    [secret],
    { signatureHeader: "X-Signature", encoding: "base64", timestampHeader: "X-Timestamp" },
    { "X-Signature": b64Digest, "X-Timestamp": String(nowSec) },
    rawBody,
    nowMs,
  );
  assert.equal(defaultTsFormatOk.ok, true);

  const rawOnlyWithTsHeader = createHmac("sha256", Buffer.from(secret, "utf8")).update(rawBody).digest("base64");
  const defaultTsFormatRejectsRawOnly = verifyProviderHmacSignature(
    [secret],
    { signatureHeader: "X-Signature", encoding: "base64", timestampHeader: "X-Timestamp" },
    { "X-Signature": rawOnlyWithTsHeader, "X-Timestamp": String(nowSec) },
    rawBody,
    nowMs,
  );
  assert.equal(defaultTsFormatRejectsRawOnly.ok, false);

  // Finding #10: leading-zero integer timestamp rejected in provider HMAC too.
  const providerLeadingZero = verifyProviderHmacSignature(
    [secret],
    { signatureHeader: "X-Signature", encoding: "base64", timestampHeader: "X-Timestamp" },
    { "X-Signature": b64Digest, "X-Timestamp": `0${nowSec}` },
    rawBody,
    nowMs,
  );
  assert.equal(providerLeadingZero.ok, false);
  if (!providerLeadingZero.ok) assert.equal(providerLeadingZero.reason, "expired_timestamp");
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

test("payloadSchemaProblem rejects ReDoS patterns, $id/$defs/patternProperties, and forbidden keys while allowing safe schemas and 'id' properties", () => {
  // Safe schemas: email, URL, order ID, payload property literally named "id", and enum data.
  assert.equal(payloadSchemaProblem({
    type: "object",
    required: ["id"],
    properties: {
      id: { type: "string", pattern: "^(?:ORD|INV)-[0-9]{1,10}$" },
      email: { type: "string", pattern: "^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\\.[a-zA-Z]{2,}$" },
      url: { type: "string", pattern: "^https?://[a-z0-9.-]+/[a-zA-Z0-9/_.-]*$" },
      status: { type: "string", enum: ["id", "$id", "open"] },
    },
  }), undefined);

  // Finding #3 & Round 2: exponential + polynomial ReDoS patterns and numeric/named backreferences rejected.
  for (const unsafe of [
    "(a+)+", "(a|aa)+$", "((a)+)+$", "((a|b)c)*", "(a)\\1", "^(?<x>a+)\\k<x>+$",
    "(?=a)b", "(?<=a)b", "a{1,500}", ".*.*", ".+.+",
    "\\w+\\w+\\w+\\w+\\w+!$", "[a-z]+[a-z]+[a-z]+[a-z]+[a-z]+!$", "[^\\n]+[^\\n]+[^\\n]+[^\\n]+!$",
    "a+b?a+", "a+b*a+", "a+(?:b)?a+", "[^\\n]+x[^\\n]+", "^a+-b+-c+-d+-e+$",
  ]) {
    assert.match(payloadSchemaProblem({ type: "object", properties: { s: { type: "string", pattern: unsafe } } }) ?? "", /pattern/i, `expected rejection for ${unsafe}`);
  }

  // Finding #3: disallowed schema keywords ($ref, $id, id, $anchor, $dynamicAnchor, $schema, $defs, definitions, patternProperties).
  assert.match(payloadSchemaProblem({ $ref: "https://evil.example/schema.json" }) ?? "", /\$ref/);
  assert.match(payloadSchemaProblem({ $id: "https://tenant-a.example/shared", type: "object" }) ?? "", /\$id/);
  assert.match(payloadSchemaProblem({ id: "legacy-id", type: "object" }) ?? "", /\bid\b/);
  assert.match(payloadSchemaProblem({ $anchor: "x", type: "object" }) ?? "", /\$anchor/);
  assert.match(payloadSchemaProblem({ $dynamicAnchor: "x", type: "object" }) ?? "", /\$dynamicAnchor/);
  assert.match(payloadSchemaProblem({ $schema: "https://json-schema.org/draft/2020-12/schema", type: "object" }) ?? "", /\$schema/);
  assert.match(payloadSchemaProblem({ $defs: { a: { type: "string" } }, type: "object" }) ?? "", /\$defs/);
  assert.match(payloadSchemaProblem({ definitions: { a: { type: "string" } }, type: "object" }) ?? "", /definitions/);
  assert.match(payloadSchemaProblem({ type: "object", patternProperties: { "^(a+)+$": { type: "string" } } }) ?? "", /patternProperties/);
  assert.match(payloadSchemaProblem(JSON.parse('{"properties":{"__proto__":{"type":"string"}}}')) ?? "", /forbidden/i);

  // Compiling two independent schemas sequentially succeeds without Ajv global schema collision (addUsedSchema: false).
  const first = validateWebhookPayload(Buffer.from('{"a":"ok"}'), { type: "object", required: ["a"], properties: { a: { type: "string" } } });
  const second = validateWebhookPayload(Buffer.from('{"b":42}'), { type: "object", required: ["b"], properties: { b: { type: "number" } } });
  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
});

test("WebhookRateLimiter enforces sliding 60-second window, Retry-After, and bounded LRU bucket cap", () => {
  const limiter = new WebhookRateLimiter(3);
  const t0 = 1_750_000_000_000;
  assert.equal(limiter.check("webhook:1", 2, t0).allowed, true);
  assert.equal(limiter.check("webhook:1", 2, t0 + 10_000).allowed, true);
  const blocked = limiter.check("webhook:1", 2, t0 + 20_000);
  assert.equal(blocked.allowed, false);
  assert.ok(blocked.retryAfterSeconds >= 39 && blocked.retryAfterSeconds <= 41);

  // Finding #4: hard maxBuckets ceiling evicts LRU entries cleanly.
  assert.equal(limiter.check("ip:2", 5, t0 + 21_000).allowed, true);
  assert.equal(limiter.check("ip:3", 5, t0 + 22_000).allowed, true);
  assert.equal(limiter.size, 3);
  // Touch webhook:1 to make ip:2 the oldest (LRU).
  assert.equal(limiter.check("webhook:1", 2, t0 + 23_000).allowed, false);
  // Adding ip:4 evicts ip:2 while staying bounded at maxBuckets=3.
  assert.equal(limiter.check("ip:4", 5, t0 + 24_000).allowed, true);
  assert.equal(limiter.size, 3);
  assert.equal(limiter.check("webhook:1", 2, t0 + 25_000).allowed, false, "recently-used webhook:1 must remain tracked");

  // Once oldest timestamp exits the 60s window, traffic resumes.
  assert.equal(limiter.check("webhook:1", 2, t0 + 60_001).allowed, true);

  // Round 2 Finding #1: steady-state unique-key flood at maxBuckets stays O(1) without resweeping every call.
  const flood = new WebhookRateLimiter(500);
  const startMs = 1_800_000_000_000;
  for (let i = 0; i < 500; i++) {
    assert.equal(flood.check(`ip:init:${i}`, 10, startMs + i).allowed, true);
  }
  const sweepsAtFull = flood.sweepCount;
  assert.equal(flood.size, 500);
  const tBefore = performance.now();
  for (let i = 0; i < 3000; i++) {
    // All within the 5-second sweep cooldown window -> O(1) LRU eviction with zero full-table sweeps.
    assert.equal(flood.check(`ip:flood:${i}`, 10, startMs + 500 + (i % 4000)).allowed, true);
  }
  const elapsedMs = performance.now() - tBefore;
  assert.equal(flood.size, 500);
  assert.equal(flood.sweepCount, sweepsAtFull, "steady-state eviction within cooldown must NOT resweep every call");
  assert.ok(elapsedMs < 1000, `expected O(1) steady-state eviction (<1s), took ${elapsedMs.toFixed(1)}ms`);
  // Once the 5-second cooldown elapses, a single sweep is permitted again.
  assert.equal(flood.check("ip:after-cooldown", 10, startMs + 6_000).allowed, true);
  assert.equal(flood.sweepCount, sweepsAtFull + 1);
});

test("resolveWebhookClientIp honors X-Forwarded-For right-to-left ONLY behind trusted proxies (Finding #4)", () => {
  const noProxies = parseTrustedProxies([]);
  assert.equal(
    resolveWebhookClientIp("198.51.100.7", "203.0.113.99", "198.51.100.7", noProxies),
    "198.51.100.7",
    "untrusted peer must not spoof X-Forwarded-For",
  );

  const trusted = parseTrustedProxies(["10.0.0.0/8", "127.0.0.1"]);
  // Untrusted peer sending spoofed X-Forwarded-For is still ignored.
  assert.equal(
    resolveWebhookClientIp("198.51.100.8", "1.1.1.1", "198.51.100.8", trusted),
    "198.51.100.8",
  );
  // Trusted proxy forwarding chain: attacker prepended 9.9.9.9, real client is 203.0.113.42, internal proxy is 10.1.2.3.
  assert.equal(
    resolveWebhookClientIp("10.0.0.1", "9.9.9.9, 203.0.113.42, 10.1.2.3", "10.0.0.1", trusted),
    "203.0.113.42",
  );
  // Trusted proxy with empty X-Forwarded-For falls back to peer socket address.
  assert.equal(
    resolveWebhookClientIp("10.0.0.1", undefined, "10.0.0.1", trusted),
    "10.0.0.1",
  );
});
