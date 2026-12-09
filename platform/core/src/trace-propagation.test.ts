import assert from "node:assert/strict";
import { test } from "node:test";
import { CAPABILITY_ID } from "./capability.ts";
import { EVENT_TYPE } from "./event.ts";
import {
  AUTOMATION_DRIVER_CAPABILITIES,
  AUTOMATION_EXTERNAL_REF_CAPABILITIES,
  AUTOMATION_TRACE_CAPABILITIES,
  captureInboundTraceHeaders,
  CORRELATION_HEADER,
  createChildTraceparent,
  deriveSpanId,
  deriveTraceId,
  formatCloudEventsTraceExtensions,
  formatExternalStatusAsOf,
  formatTraceparent,
  generateSpanId,
  isValidSpanId,
  isValidTraceId,
  isValidTraceparent,
  parseTraceparent,
  sanitizeCorrelationId,
  TRACE_REFS_DRIVERS_EVENTS,
  TRACEPARENT_HEADER,
} from "./trace-propagation.ts";

test("parseTraceparent strictly validates W3C 00-<32hex>-<16hex>-<2hex> and rejects malformed or all-zero IDs", () => {
  const valid = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";
  const parsed = parseTraceparent(valid);
  assert.ok(parsed);
  assert.equal(parsed.version, "00");
  assert.equal(parsed.traceId, "4bf92f3577b34da6a3ce929d0e0e4736");
  assert.equal(parsed.parentId, "00f067aa0ba902b7");
  assert.equal(parsed.flags, "01");
  assert.equal(parsed.sampled, true);
  assert.equal(isValidTraceparent(valid), true);

  const unsampled = parseTraceparent("00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-00");
  assert.ok(unsampled);
  assert.equal(unsampled.sampled, false);

  const invalidSamples = [
    "",
    "not-a-traceparent",
    // All-zero traceId
    "00-00000000000000000000000000000000-00f067aa0ba902b7-01",
    // All-zero spanId
    "00-4bf92f3577b34da6a3ce929d0e0e4736-0000000000000000-01",
    // Uppercase hex
    "00-4BF92F3577B34DA6A3CE929D0E0E4736-00f067aa0ba902b7-01",
    // Version ff or unsupported version
    "ff-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
    "01-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
    // CRLF header injection attempt
    "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01\r\nX-Injected: evil",
    // Wrong lengths
    "00-4bf92f3577b34da6-00f067aa0ba902b7-01",
    "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa-01",
    "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01-extra",
  ];
  for (const sample of invalidSamples) {
    assert.equal(parseTraceparent(sample), undefined, `Expected rejection for ${JSON.stringify(sample)}`);
    assert.equal(isValidTraceparent(sample), false);
  }
});

test("deriveTraceId and deriveSpanId are deterministic, non-zero, and W3C compliant", () => {
  const t1 = deriveTraceId("corr-crm-discount-42");
  const t2 = deriveTraceId("corr-crm-discount-42");
  const t3 = deriveTraceId("corr-crm-discount-43");
  assert.equal(t1, t2);
  assert.notEqual(t1, t3);
  assert.equal(isValidTraceId(t1), true);
  assert.equal(t1.length, 32);

  const s1 = deriveSpanId("step-1");
  const s2 = deriveSpanId("step-1");
  const s3 = deriveSpanId("step-2");
  assert.equal(s1, s2);
  assert.notEqual(s1, s3);
  assert.equal(isValidSpanId(s1), true);
  assert.equal(isValidSpanId(generateSpanId()), true);
});

test("createChildTraceparent preserves inbound traceId and produces fresh child spanId", () => {
  const inbound = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";
  const child1 = createChildTraceparent({ traceparent: inbound, correlationId: "corr-1", spanSeed: "hop-1" });
  const child2 = createChildTraceparent({ traceparent: inbound, correlationId: "corr-1", spanSeed: "hop-2" });
  assert.equal(child1.traceId, "4bf92f3577b34da6a3ce929d0e0e4736");
  assert.equal(child2.traceId, "4bf92f3577b34da6a3ce929d0e0e4736");
  assert.equal(child1.parentSpanId, "00f067aa0ba902b7");
  assert.notEqual(child1.spanId, child2.spanId);
  assert.notEqual(child1.spanId, "00f067aa0ba902b7");
  assert.equal(child1.traceparent, formatTraceparent(child1.traceId, child1.spanId, true));

  // Without inbound traceparent, derives deterministically from correlationId
  const derived1 = createChildTraceparent({ correlationId: "run-corr-99", spanSeed: "read-crm" });
  const derived2 = createChildTraceparent({ correlationId: "run-corr-99", spanSeed: "write-crm" });
  assert.equal(derived1.traceId, derived2.traceId);
  assert.notEqual(derived1.spanId, derived2.spanId);
});

test("captureInboundTraceHeaders sanitizes headers and rejects CRLF/injection values", () => {
  const good = captureInboundTraceHeaders({
    Traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
    [CORRELATION_HEADER]: "erp-order:po-1001",
  });
  assert.equal(good.traceId, "4bf92f3577b34da6a3ce929d0e0e4736");
  assert.equal(good.parentSpanId, "00f067aa0ba902b7");
  assert.equal(good.correlationId, "erp-order:po-1001");

  const injected = captureInboundTraceHeaders({
    [TRACEPARENT_HEADER]: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01\r\nEvil: 1",
    [CORRELATION_HEADER]: "bad\r\ncorrelation",
  });
  assert.equal(injected.traceparent, undefined);
  assert.equal(injected.traceId, undefined);
  assert.equal(injected.correlationId, undefined);
  assert.equal(sanitizeCorrelationId("ok-corr_1:2/3@4"), "ok-corr_1:2/3@4");
  assert.equal(sanitizeCorrelationId("has spaces not allowed"), undefined);
});

test("formatCloudEventsTraceExtensions emits valid CloudEvents traceparent attribute", () => {
  const ext = formatCloudEventsTraceExtensions({ correlationId: "corr-evt-7", spanSeed: "evt-1" });
  assert.equal(isValidTraceparent(ext.traceparent), true);
  assert.equal(parseTraceparent(ext.traceparent)?.traceId, deriveTraceId("corr-evt-7"));
});

test("formatExternalStatusAsOf formats Y.4 status-as-of label cleanly", () => {
  assert.equal(
    formatExternalStatusAsOf({
      systemName: "Acme CRM",
      lastSeenStatus: "Proposal Sent",
      lastSeenAt: "2026-12-09T09:00:00.000Z",
    }),
    "Proposal Sent — status as of 2026-12-09T09:00:00.000Z, from Acme CRM",
  );
});

test("BP78 capability IDs and event types match CAPABILITY_ID and EVENT_TYPE contracts", () => {
  for (const id of [
    ...Object.values(AUTOMATION_TRACE_CAPABILITIES),
    ...Object.values(AUTOMATION_EXTERNAL_REF_CAPABILITIES),
    ...Object.values(AUTOMATION_DRIVER_CAPABILITIES),
  ]) {
    assert.match(id, CAPABILITY_ID, `Invalid capability ID: ${id}`);
  }
  for (const type of Object.values(TRACE_REFS_DRIVERS_EVENTS)) {
    assert.match(type, EVENT_TYPE, `Invalid event type: ${type}`);
  }
});
