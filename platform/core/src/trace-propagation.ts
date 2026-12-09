import type { JsonSchema } from "./capability.ts";
import {
  FAILURE_CLASSES,
  STAGE_TIME_CLASSES,
  type FailureClass,
  type ProcessStageTimingRecord,
  type StageTimeClass,
} from "./outcomes-stages.ts";
import { externalRecordSchema, type ExternalRecordReference } from "./resource.ts";

/*
 * Shared contracts and pure W3C Trace Context propagation helpers for BP78:
 *   - Part Y.1: Distributed Trace Across Systems (`traceparent`, `X-Open-Workspace-Correlation`, CloudEvents extension)
 *   - Part Y.4: `ExternalRecordReference` status/timestamp persistence (never copies remote payloads) & `outsideRecord` anchor
 *   - Part Y.5: Declared Process Drivers (`workspace` vs `outside_system`) & Handover Points
 *
 * Pure TypeScript types, constants, JSON Schemas, and deterministic helpers shared across page,
 * server, worker, database, and CLI packages with zero Node-only or domain-module imports.
 */

// ---------------------------------------------------------------------------
// 1. W3C Trace Context (2021-11-23) & Correlation Propagation Helpers (Y.1)
// ---------------------------------------------------------------------------

export const TRACEPARENT_HEADER = "traceparent";
export const CORRELATION_HEADER = "X-Open-Workspace-Correlation";
export const CORRELATION_HEADER_LOWER = "x-open-workspace-correlation";
export const W3C_TRACE_VERSION = "00";
export const W3C_TRACE_FLAGS_SAMPLED = "01";
export const W3C_TRACE_FLAGS_UNSAMPLED = "00";

const ZERO_TRACE_ID = "00000000000000000000000000000000";
const ZERO_SPAN_ID = "0000000000000000";
const TRACE_ID_RE = /^[0-9a-f]{32}$/;
const SPAN_ID_RE = /^[0-9a-f]{16}$/;
const TRACEPARENT_V00_RE = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const CORRELATION_ID_RE = /^[A-Za-z0-9._:/@-]{1,200}$/;

export interface ParsedTraceparent {
  version: "00";
  traceId: string;
  parentId: string;
  flags: string;
  sampled: boolean;
  raw: string;
}

export interface OutboundTraceContext {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  traceparent: string;
  correlationId: string;
  sampled: boolean;
}

export interface CapturedInboundTrace {
  traceparent?: string;
  traceId?: string;
  parentSpanId?: string;
  sampled?: boolean;
  correlationId?: string;
}

export function isValidTraceId(value: unknown): value is string {
  return typeof value === "string" && TRACE_ID_RE.test(value) && value !== ZERO_TRACE_ID;
}

export function isValidSpanId(value: unknown): value is string {
  return typeof value === "string" && SPAN_ID_RE.test(value) && value !== ZERO_SPAN_ID;
}

/**
 * Strictly validates and parses a W3C Trace Context `traceparent` header (`00-<32hex>-<16hex>-<2hex>`).
 * Rejects malformed strings, CR/LF or control-character injection, uppercase hex, unsupported versions,
 * and all-zero `trace-id` or `parent-id`.
 */
export function parseTraceparent(raw: unknown): ParsedTraceparent | undefined {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 128) return undefined;
  if (CONTROL_CHAR_RE.test(raw)) return undefined;
  const trimmed = raw.trim();
  const match = TRACEPARENT_V00_RE.exec(trimmed);
  if (!match) return undefined;
  const [, traceId, parentId, flags] = match;
  if (traceId === ZERO_TRACE_ID || parentId === ZERO_SPAN_ID) return undefined;
  const flagsByte = Number.parseInt(flags, 16);
  return {
    version: "00",
    traceId,
    parentId,
    flags,
    sampled: (flagsByte & 0x01) === 1,
    raw: `00-${traceId}-${parentId}-${flags}`,
  };
}

export function isValidTraceparent(raw: unknown): raw is string {
  return parseTraceparent(raw) !== undefined;
}

/**
 * Strictly sanitizes an inbound or outbound `X-Open-Workspace-Correlation` value.
 * Rejects CR/LF, control characters, whitespace, or values outside `[A-Za-z0-9._:/@-]{1,200}`.
 */
export function sanitizeCorrelationId(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  if (CONTROL_CHAR_RE.test(raw)) return undefined;
  const trimmed = raw.trim();
  if (!CORRELATION_ID_RE.test(trimmed)) return undefined;
  return trimmed;
}

// Compact pure-TypeScript SHA-256 (FIPS 180-4) so `deriveTraceId` / `deriveSpanId`
// are 100% deterministic and identical in browser, Node, and worker runtimes without Node imports.
const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function sha256Hex(input: string): string {
  const bytes = new TextEncoder().encode(input);
  const bitLen = bytes.length * 8;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;
  const w = new Uint32Array(64);

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i++) {
      const s0 = ((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^ ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^ (w[i - 15] >>> 3);
      const s1 = ((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^ ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
    for (let i = 0; i < 64; i++) {
      const s1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + s1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const s0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (s0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + temp1) >>> 0;
      d = c; c = b; b = a; a = (temp1 + temp2) >>> 0;
    }
    h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7].map((v) => v.toString(16).padStart(8, "0")).join("");
}

/**
 * Deterministically derives a valid non-zero 32-hex W3C Trace Context `traceId` from a workspace `correlationId`.
 * Calling this with the same `correlationId` across steps, services, or workers always yields the exact same `traceId`.
 */
export function deriveTraceId(correlationId: string): string {
  const cleaned = correlationId.trim();
  if (!cleaned) {
    throw new Error("correlationId must be a non-empty string to derive a W3C traceId.");
  }
  const candidate = sha256Hex(`open-workspace:trace-id:v1:${cleaned}`).slice(0, 32);
  return candidate === ZERO_TRACE_ID ? `${"0".repeat(31)}1` : candidate;
}

/** Deterministically derives a valid non-zero 16-hex W3C `spanId` from a seed string. */
export function deriveSpanId(seed: string): string {
  const cleaned = seed.trim();
  if (!cleaned) {
    throw new Error("seed must be a non-empty string to derive a W3C spanId.");
  }
  const candidate = sha256Hex(`open-workspace:span-id:v1:${cleaned}`).slice(0, 16);
  return candidate === ZERO_SPAN_ID ? `${"0".repeat(15)}1` : candidate;
}

/** Generates a fresh non-zero random 16-hex W3C `spanId`. */
export function generateSpanId(): string {
  const bytes = new Uint8Array(8);
  for (let attempt = 0; attempt < 4; attempt++) {
    if (typeof globalThis.crypto?.getRandomValues === "function") {
      globalThis.crypto.getRandomValues(bytes);
    } else {
      for (let i = 0; i < 8; i++) bytes[i] = Math.floor(Math.random() * 256);
    }
    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
    if (hex !== ZERO_SPAN_ID) return hex;
  }
  return "0000000000000001";
}

/** Formats a validated W3C Trace Context `traceparent` header value. */
export function formatTraceparent(traceId: string, spanId: string, sampled = true): string {
  if (!isValidTraceId(traceId)) {
    throw new Error(`Invalid W3C traceId: ${traceId}`);
  }
  if (!isValidSpanId(spanId)) {
    throw new Error(`Invalid W3C spanId: ${spanId}`);
  }
  return `${W3C_TRACE_VERSION}-${traceId}-${spanId}-${sampled ? W3C_TRACE_FLAGS_SAMPLED : W3C_TRACE_FLAGS_UNSAMPLED}`;
}

/**
 * Creates a fresh child span `traceparent` inheriting `traceId` from an inbound `traceparent`
 * (when valid) or deterministically deriving it from `correlationId`.
 */
export function createChildTraceparent(input: {
  traceparent?: string;
  correlationId?: string;
  spanId?: string;
  spanSeed?: string;
  sampled?: boolean;
}): OutboundTraceContext {
  const parsed = parseTraceparent(input.traceparent);
  const correlationId = sanitizeCorrelationId(input.correlationId) ?? parsed?.traceId ?? deriveTraceId(input.spanSeed ?? "default");
  const traceId = parsed ? parsed.traceId : deriveTraceId(correlationId);
  const parentSpanId = parsed?.parentId;
  const sampled = input.sampled ?? parsed?.sampled ?? true;
  const spanId = isValidSpanId(input.spanId)
    ? input.spanId
    : input.spanSeed
      ? deriveSpanId(input.spanSeed)
      : generateSpanId();
  return {
    traceId,
    spanId,
    ...(parentSpanId ? { parentSpanId } : {}),
    traceparent: formatTraceparent(traceId, spanId, sampled),
    correlationId,
    sampled,
  };
}

/**
 * Formats CloudEvents Distributed Tracing extension attributes (`traceparent`)
 * for outbound CloudEvents 1.0 envelopes and webhook deliveries (Y.1).
 */
export function formatCloudEventsTraceExtensions(input: {
  traceparent?: string;
  correlationId?: string;
  spanId?: string;
  spanSeed?: string;
  sampled?: boolean;
}): { traceparent: string } {
  const parsed = parseTraceparent(input.traceparent);
  if (parsed && !input.spanId && !input.spanSeed) {
    return { traceparent: parsed.raw };
  }
  const child = createChildTraceparent(input);
  return { traceparent: child.traceparent };
}

function readHeader(
  headers: Record<string, string | string[] | undefined>,
  name: string,
): string | undefined {
  const target = name.toLowerCase();
  const direct = headers[target] ?? headers[name];
  if (direct !== undefined) {
    return Array.isArray(direct) ? direct[0] : direct;
  }
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === target) {
      return Array.isArray(value) ? value[0] : value;
    }
  }
  return undefined;
}

/**
 * Captures and strictly validates inbound `traceparent` and `X-Open-Workspace-Correlation` headers.
 * Malformed or injection-bearing values are silently dropped (never trusted).
 */
export function captureInboundTraceHeaders(
  headers: Record<string, string | string[] | undefined>,
): CapturedInboundTrace {
  const parsed = parseTraceparent(readHeader(headers, TRACEPARENT_HEADER));
  const correlationId = sanitizeCorrelationId(readHeader(headers, CORRELATION_HEADER));
  return {
    ...(parsed
      ? {
          traceparent: parsed.raw,
          traceId: parsed.traceId,
          parentSpanId: parsed.parentId,
          sampled: parsed.sampled,
        }
      : {}),
    ...(correlationId ? { correlationId } : {}),
  };
}

// ---------------------------------------------------------------------------
// 2. Part Y.1: Cross-System Trace Spans & Unified Trace Timeline
// ---------------------------------------------------------------------------

export const TRACE_SPAN_DIRECTIONS = ["inbound", "outbound", "internal"] as const;
export type TraceSpanDirection = (typeof TRACE_SPAN_DIRECTIONS)[number];

export const TRACE_SPAN_CHANNELS = [
  "http",
  "mcp",
  "a2a",
  "cloudevents",
  "webhook",
  "flow",
  "decision",
  "incident",
] as const;
export type TraceSpanChannel = (typeof TRACE_SPAN_CHANNELS)[number];

export const TRACE_SPAN_STATUSES = ["ok", "error", "pending"] as const;
export type TraceSpanStatus = (typeof TRACE_SPAN_STATUSES)[number];

export interface CrossSystemTraceSpan {
  id: string;
  workspaceId: string;
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  correlationId: string;
  traceparent: string;
  direction: TraceSpanDirection;
  channel: TraceSpanChannel;
  operationName: string;
  connectionId?: string;
  decisionId?: string;
  flowRunId?: string;
  incidentId?: string;
  stageTimeClass?: StageTimeClass;
  failureClass?: FailureClass;
  status: TraceSpanStatus;
  startedAt: number;
  endedAt?: number;
  durationMs?: number;
  externalRecord?: ExternalRecordReference;
  sourceResourceType?: string;
  sourceResourceId?: string;
  metadata?: Record<string, unknown>;
}

export interface TraceStageBucket {
  stageTimeClass: StageTimeClass;
  count: number;
  totalDurationMs: number;
}

export interface TraceSummaryEntry {
  traceId: string;
  traceparent: string;
  correlationId: string;
  spanCount: number;
  channels: TraceSpanChannel[];
  status: TraceSpanStatus;
  startedAt: number;
  endedAt: number;
  totalDurationMs: number;
  decisionIds: string[];
  flowRunIds: string[];
  connectionIds: string[];
  externalReferenceCount: number;
}

// ---------------------------------------------------------------------------
// 3. Part Y.4: External Record References (Never Copies Remote State)
// ---------------------------------------------------------------------------

export interface StoredExternalRecordReference {
  id: string;
  workspaceId: string;
  connectionId: string;
  systemName: string;
  recordType: string;
  recordId: string;
  displayLabel: string;
  field?: string;
  href?: string;
  lastSeenStatus?: string;
  lastSeenAt?: string;
  decisionId?: string;
  correlationId?: string;
  createdAt: number;
  updatedAt: number;
  createdBy: string;
}

/** Formats the canonical Y.4 external record status string ("status as of <time>, from <system>"). */
export function formatExternalStatusAsOf(
  ref: Pick<StoredExternalRecordReference, "lastSeenStatus" | "lastSeenAt" | "systemName">,
): string {
  const system = ref.systemName.trim() || "outside system";
  if (ref.lastSeenStatus && ref.lastSeenAt) {
    return `${ref.lastSeenStatus} — status as of ${ref.lastSeenAt}, from ${system}`;
  }
  if (ref.lastSeenAt) {
    return `Status as of ${ref.lastSeenAt}, from ${system}`;
  }
  if (ref.lastSeenStatus) {
    return `${ref.lastSeenStatus} — from ${system}`;
  }
  return `Reference from ${system}`;
}

/** Projects a stored record into the canonical payload-free `ExternalRecordReference` wire type. */
export function toExternalRecordReference(stored: StoredExternalRecordReference): ExternalRecordReference {
  return {
    label: stored.displayLabel,
    recordId: stored.recordId,
    connectionId: stored.connectionId,
    systemName: stored.systemName,
    ...(stored.href ? { href: stored.href } : {}),
    ...(stored.lastSeenStatus ? { lastSeenStatus: stored.lastSeenStatus } : {}),
    ...(stored.lastSeenAt ? { lastSeenAt: stored.lastSeenAt } : {}),
  };
}

// ---------------------------------------------------------------------------
// 4. Part Y.5: Declared Process Drivers & Handover Points
// ---------------------------------------------------------------------------

export const DRIVER_TARGET_KINDS = ["flow", "subflow", "decision_action"] as const;
export type DriverTargetKind = (typeof DRIVER_TARGET_KINDS)[number];

export const DRIVER_KINDS = ["workspace", "outside_system"] as const;
export type DriverKind = (typeof DRIVER_KINDS)[number];

export const HANDOVER_STATES = ["idle", "running", "completed_reported", "failed"] as const;
export type HandoverState = (typeof HANDOVER_STATES)[number];

export const HANDOVER_POINT_KINDS = [
  "capability",
  "webhook",
  "cloudevent",
  "callback",
  "connection_operation",
] as const;
export type HandoverPointKind = (typeof HANDOVER_POINT_KINDS)[number];

export interface HandoverPointSpec {
  kind: HandoverPointKind;
  name: string;
  endpoint?: string;
  eventType?: string;
  payloadSchema?: Record<string, unknown>;
  description?: string;
}

export interface DriverRetryPolicy {
  maxRetries?: number;
  timeoutMs?: number;
  backoffMs?: number;
}

export interface DeclaredProcessDriver {
  id: string;
  workspaceId: string;
  targetKind: DriverTargetKind;
  targetId: string;
  driverKind: DriverKind;
  driverSystemName?: string;
  connectionId?: string;
  startHandover?: HandoverPointSpec;
  endHandover?: HandoverPointSpec;
  retryPolicy?: DriverRetryPolicy;
  handoverState: HandoverState;
  completedAt?: number;
  completionReceipt?: Record<string, unknown>;
  createdAt: number;
  updatedAt: number;
}

export interface UnifiedTraceTimeline {
  traceId: string;
  traceparent: string;
  correlationIds: string[];
  spans: CrossSystemTraceSpan[];
  stages: ProcessStageTimingRecord[];
  externalReferences: (StoredExternalRecordReference & { statusAsOfText: string; anchorHref: string })[];
  drivers: DeclaredProcessDriver[];
  summary: {
    totalSpans: number;
    totalDurationMs: number;
    redactedSpanCount: number;
    byStageTimeClass: TraceStageBucket[];
    byChannel: Record<string, number>;
    hasErrors: boolean;
  };
}

// ---------------------------------------------------------------------------
// 5. Capability IDs & Event Types (BP78)
// ---------------------------------------------------------------------------

export const AUTOMATION_TRACE_CAPABILITIES = {
  timeline: "automation.trace.timeline",
  list: "automation.trace.list",
} as const;

export const AUTOMATION_EXTERNAL_REF_CAPABILITIES = {
  upsert: "automation.externalRef.upsert",
  get: "automation.externalRef.get",
  list: "automation.externalRef.list",
  refreshStatus: "automation.externalRef.refreshStatus",
  resolveAnchor: "automation.externalRef.resolveAnchor",
} as const;

export const AUTOMATION_DRIVER_CAPABILITIES = {
  declare: "automation.driver.declare",
  get: "automation.driver.get",
  list: "automation.driver.list",
  reportHandover: "automation.driver.reportHandover",
} as const;

export const TRACE_REFS_DRIVERS_EVENTS = {
  spanRecorded: "automation.trace.spanRecorded",
  externalRefObserved: "automation.externalRef.observed",
  driverHandoverCompleted: "automation.driver.handoverCompleted",
} as const;

// ---------------------------------------------------------------------------
// 6. Runtime JSON Schemas
// ---------------------------------------------------------------------------

const nonempty: JsonSchema = { type: "string", minLength: 1 };
const nonNegInt: JsonSchema = { type: "integer", minimum: 0 };
const freeObj: JsonSchema = { type: "object", additionalProperties: true };

export const crossSystemTraceSpanSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "id",
    "workspaceId",
    "traceId",
    "spanId",
    "correlationId",
    "traceparent",
    "direction",
    "channel",
    "operationName",
    "status",
    "startedAt",
  ],
  properties: {
    id: nonempty,
    workspaceId: nonempty,
    traceId: { type: "string", pattern: "^[0-9a-f]{32}$" },
    spanId: { type: "string", pattern: "^[0-9a-f]{16}$" },
    parentSpanId: { type: "string", pattern: "^[0-9a-f]{16}$" },
    correlationId: nonempty,
    traceparent: { type: "string", pattern: "^00-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$" },
    direction: { type: "string", enum: [...TRACE_SPAN_DIRECTIONS] },
    channel: { type: "string", enum: [...TRACE_SPAN_CHANNELS] },
    operationName: nonempty,
    connectionId: nonempty,
    decisionId: nonempty,
    flowRunId: nonempty,
    incidentId: nonempty,
    stageTimeClass: { type: "string", enum: [...STAGE_TIME_CLASSES] },
    failureClass: { type: "string", enum: [...FAILURE_CLASSES] },
    status: { type: "string", enum: [...TRACE_SPAN_STATUSES] },
    startedAt: nonNegInt,
    endedAt: nonNegInt,
    durationMs: nonNegInt,
    externalRecord: externalRecordSchema,
    sourceResourceType: nonempty,
    sourceResourceId: nonempty,
    metadata: freeObj,
  },
};

export const storedExternalRecordReferenceSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "id",
    "workspaceId",
    "connectionId",
    "systemName",
    "recordType",
    "recordId",
    "displayLabel",
    "createdAt",
    "updatedAt",
    "createdBy",
  ],
  properties: {
    id: nonempty,
    workspaceId: nonempty,
    connectionId: nonempty,
    systemName: nonempty,
    recordType: nonempty,
    recordId: nonempty,
    displayLabel: nonempty,
    field: nonempty,
    href: { type: "string", pattern: "^https://", maxLength: 2048 },
    lastSeenStatus: nonempty,
    lastSeenAt: nonempty,
    decisionId: nonempty,
    correlationId: nonempty,
    createdAt: nonNegInt,
    updatedAt: nonNegInt,
    createdBy: nonempty,
  },
};

export const handoverPointSpecSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["kind", "name"],
  properties: {
    kind: { type: "string", enum: [...HANDOVER_POINT_KINDS] },
    name: { type: "string", minLength: 1, maxLength: 200 },
    endpoint: { type: "string", minLength: 1, maxLength: 2048 },
    eventType: { type: "string", minLength: 1, maxLength: 200 },
    payloadSchema: freeObj,
    description: { type: "string", maxLength: 1000 },
  },
};

export const driverRetryPolicySchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    maxRetries: { type: "integer", minimum: 0, maximum: 100 },
    timeoutMs: { type: "integer", minimum: 0, maximum: 2_592_000_000 },
    backoffMs: { type: "integer", minimum: 0, maximum: 86_400_000 },
  },
};

export const declaredProcessDriverSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["id", "workspaceId", "targetKind", "targetId", "driverKind", "handoverState", "createdAt", "updatedAt"],
  properties: {
    id: nonempty,
    workspaceId: nonempty,
    targetKind: { type: "string", enum: [...DRIVER_TARGET_KINDS] },
    targetId: nonempty,
    driverKind: { type: "string", enum: [...DRIVER_KINDS] },
    driverSystemName: nonempty,
    connectionId: nonempty,
    startHandover: handoverPointSpecSchema,
    endHandover: handoverPointSpecSchema,
    retryPolicy: driverRetryPolicySchema,
    handoverState: { type: "string", enum: [...HANDOVER_STATES] },
    completedAt: nonNegInt,
    completionReceipt: freeObj,
    createdAt: nonNegInt,
    updatedAt: nonNegInt,
  },
};
