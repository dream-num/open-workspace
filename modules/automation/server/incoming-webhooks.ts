import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { Readable } from "node:stream";
import { Ajv, type ValidateFunction } from "ajv";
import type { FlowDocument, FlowFinding } from "@open-workspace/automation-contracts";
import {
  DEFAULT_TIMESTAMP_TOLERANCE_SECONDS, DEFAULT_WEBHOOK_IP_RATE_LIMIT_PER_MINUTE, DEFAULT_WEBHOOK_MAX_BODY_BYTES,
  DEFAULT_WEBHOOK_RATE_LIMIT_PER_MINUTE, INCOMING_WEBHOOK_ROUTE, INCOMING_WEBHOOK_STARTER_KEY,
  INCOMING_WEBHOOKS_ENABLED_SETTING, MAX_PAYLOAD_DATA_DEPTH, MAX_TIMESTAMP_TOLERANCE_SECONDS,
  MAX_WEBHOOK_BODY_BYTES, MAX_WEBHOOK_RATE_LIMIT_PER_MINUTE, MIN_WEBHOOK_MAX_BODY_BYTES,
  MIN_WEBHOOK_RATE_LIMIT_PER_MINUTE, REPLAY_TTL_MS,
  incomingWebhookEvents, incomingWebhookOperations, payloadSchemaProblem, startsOnIncomingWebhook,
  type IncomingWebhookHmacMode, type IncomingWebhookListView, type IncomingWebhookRunAsKind,
  type IncomingWebhookValidationIssue, type IncomingWebhookView, type IncomingWebhookWithSecret,
  type ProviderHmacConfig,
} from "@open-workspace/automation-contracts/incoming-webhooks";
import type { Availability, CapabilityDefinition, JsonSchema } from "@open-workspace/core/capability";
import { SYSTEM_ACTOR, type ExecutionContext } from "@open-workspace/core/context";
import { captureInboundTraceHeaders, createChildTraceparent, sanitizeCorrelationId } from "@open-workspace/core/trace-propagation";
import { attachCloudEventsToFlowInput, parseCloudEventsIntake } from "./cloudevents-intake.ts";
import { recordCrossSystemSpan, type CrossSystemTracesRepository } from "@open-workspace/server-core/trace-propagation";
import { WorkspaceError, type ErrorCode } from "@open-workspace/core/errors";
import { SECRET_PREFIX, webhookHeaders } from "@open-workspace/core/subscription";
import {
  grantedAdminPrivilege,
  isUnrestrictedOrgAdmin,
  type AdminPrivilegeService,
} from "@open-workspace/server-core/admin-roles";
import type { AuditRepository } from "@open-workspace/server-core/audit";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { SecretStore } from "@open-workspace/server-core/config/secrets";
import type { ConfigurationService } from "@open-workspace/server-core/config/service";
import type { Events } from "@open-workspace/server-core/events";
import type { Memberships } from "@open-workspace/server-core/memberships";
import type { ServiceAccounts } from "@open-workspace/server-core/service-accounts";
import { newSecret } from "@open-workspace/server-core/subscriptions/webhooks";
import type { AutomationRepository, DocumentFlow, DocumentRun, RunActor, StoredIncomingWebhook } from "./repository.ts";

/*
 * BP52 Step C — Incoming-Webhook Flow Starter (2026-12-06 supplement section C.5, Issue #1201):
 * - Unique unauthenticated endpoint `POST /workspace-api/automation/incoming/<token>`.
 * - Sealed HMAC signing secret returned ONCE on create & rotate; immediate invalidation on rotate.
 * - Constant-time HMAC verification: Standard Webhooks (default, ±5 min window + replay-id dedup)
 *   or configurable Provider HMAC (header, prefix, hex/base64, optional timestamp & replay-id).
 * - Streaming body size enforcement (413) before unbounded buffering, plus per-webhook & per-IP rate limits (429).
 * - JSON Schema payload validation (400) with depth, regex and prototype-pollution guards.
 * - Strict execution identity: flow owner or explicitly authorized service account — NEVER the caller.
 * - Organization & per-department enable/disable policy (`automation.incomingWebhooks.enabled`, 403).
 */

export type HeaderMap = Record<string, string | string[] | undefined>;

const FORBIDDEN_PAYLOAD_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const HEADER_NAME_RE = /^[A-Za-z0-9-]+$/;
const HEX_SHA256_RE = /^[0-9a-f]{64}$/;
const UNIX_TIMESTAMP_RE = /^(0|[1-9]\d*)$/;
const MAX_STANDARD_SIGNATURE_CANDIDATES = 16;
const MAX_COMPILED_SCHEMAS = 500;
const DEFAULT_MAX_RATE_LIMIT_BUCKETS = 10_000;
const NO_TIMESTAMP_REPLAY_TTL_MS = 24 * 60 * 60 * 1000;

export const sha256Hex = (value: string): string => createHash("sha256").update(value, "utf8").digest("hex");

function headerOf(headers: HeaderMap, name: string): string | undefined {
  const lower = name.toLowerCase();
  const direct = headers[lower];
  if (direct !== undefined) return Array.isArray(direct) ? direct[0] : direct;
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower) return Array.isArray(value) ? value[0] : value;
  }
  return undefined;
}

export function constantTimeEqualBytes(left: Buffer, right: Buffer): boolean {
  return left.length === right.length && timingSafeEqual(left, right);
}

export function constantTimeEqualText(left: string, right: string): boolean {
  return constantTimeEqualBytes(Buffer.from(left, "utf8"), Buffer.from(right, "utf8"));
}

export type SignatureVerificationResult =
  | { ok: true; deliveryId: string; replayId?: string }
  | { ok: false; reason: string; message: string };

/**
 * Verifies Standard Webhooks headers (`webhook-id`, `webhook-timestamp`, `webhook-signature`)
 * against the exact raw request bytes with constant-time `timingSafeEqual` and ±5-minute freshness.
 */
export function verifyStandardWebhooksSignature(
  secrets: readonly string[],
  headers: HeaderMap,
  rawBody: Buffer,
  nowMs: number,
  toleranceSeconds = DEFAULT_TIMESTAMP_TOLERANCE_SECONDS,
): SignatureVerificationResult {
  const webhookId = headerOf(headers, webhookHeaders.id)?.trim();
  const rawTimestamp = headerOf(headers, webhookHeaders.timestamp)?.trim();
  const rawSignature = headerOf(headers, webhookHeaders.signature)?.trim();
  if (!webhookId || !rawTimestamp || !rawSignature) {
    return {
      ok: false,
      reason: "missing_headers",
      message: "Missing required Standard Webhooks headers (webhook-id, webhook-timestamp, webhook-signature).",
    };
  }
  if (!UNIX_TIMESTAMP_RE.test(rawTimestamp)) {
    return {
      ok: false,
      reason: "expired_timestamp",
      message: "The webhook-timestamp header must be a canonical integer Unix timestamp in seconds.",
    };
  }
  const timestamp = Number(rawTimestamp);
  if (!Number.isSafeInteger(timestamp) || Math.abs(nowMs / 1000 - timestamp) > toleranceSeconds) {
    return {
      ok: false,
      reason: "expired_timestamp",
      message: `The webhook-timestamp is outside the allowed ${toleranceSeconds}-second freshness window.`,
    };
  }
  const candidates = rawSignature.split(/\s+/).filter(Boolean);
  if (!candidates.length || candidates.length > MAX_STANDARD_SIGNATURE_CANDIDATES) {
    return {
      ok: false,
      reason: "invalid_signature",
      message: !candidates.length
        ? "The webhook-signature header is empty."
        : `The webhook-signature header exceeds the maximum of ${MAX_STANDARD_SIGNATURE_CANDIDATES} signature candidates.`,
    };
  }
  const signedBytes = Buffer.concat([Buffer.from(`${webhookId}.${timestamp}.`, "utf8"), rawBody]);
  for (const secret of secrets) {
    const key = Buffer.from(secret.startsWith(SECRET_PREFIX) ? secret.slice(SECRET_PREFIX.length) : secret, "base64");
    const expected = Buffer.from(`v1,${createHmac("sha256", key).update(signedBytes).digest("base64")}`, "utf8");
    for (const candidate of candidates) {
      if (constantTimeEqualBytes(Buffer.from(candidate, "utf8"), expected)) {
        return { ok: true, deliveryId: webhookId, replayId: webhookId };
      }
    }
  }
  return {
    ok: false,
    reason: "invalid_signature",
    message: "The webhook-signature header did not match any valid signing secret.",
  };
}

/**
 * Verifies a third-party provider's custom HMAC-SHA256 header against the exact raw request bytes
 * using constant-time `timingSafeEqual`. Supports custom header name, optional prefix (e.g. `sha256=`),
 * `hex` or `base64` digest encoding, optional timestamp freshness header, and optional replay-id header.
 */
export function verifyProviderHmacSignature(
  secrets: readonly string[],
  config: ProviderHmacConfig,
  headers: HeaderMap,
  rawBody: Buffer,
  nowMs: number,
): SignatureVerificationResult {
  const sigHeaderName = config.signatureHeader?.trim();
  if (!sigHeaderName) {
    return { ok: false, reason: "misconfigured_hmac", message: "Provider HMAC signature header is not configured." };
  }
  const rawSig = headerOf(headers, sigHeaderName)?.trim();
  if (!rawSig) {
    return { ok: false, reason: "missing_signature", message: `Missing required signature header ${sigHeaderName}.` };
  }

  let rawTimestamp: string | undefined;
  if (config.timestampHeader) {
    rawTimestamp = headerOf(headers, config.timestampHeader)?.trim();
    if (!rawTimestamp) {
      return { ok: false, reason: "missing_timestamp", message: `Missing required timestamp header ${config.timestampHeader}.` };
    }
    let tsSeconds: number;
    if (/^\d+$/.test(rawTimestamp)) {
      if (!UNIX_TIMESTAMP_RE.test(rawTimestamp)) {
        return { ok: false, reason: "expired_timestamp", message: `Invalid timestamp header ${config.timestampHeader}.` };
      }
      tsSeconds = Number(rawTimestamp);
    } else {
      const parsed = Date.parse(rawTimestamp);
      if (!Number.isFinite(parsed)) {
        return { ok: false, reason: "expired_timestamp", message: `Invalid timestamp header ${config.timestampHeader}.` };
      }
      tsSeconds = parsed / 1000;
    }
    const tolerance = config.toleranceSeconds ?? DEFAULT_TIMESTAMP_TOLERANCE_SECONDS;
    if (!Number.isFinite(tsSeconds) || Math.abs(nowMs / 1000 - tsSeconds) > tolerance) {
      return { ok: false, reason: "expired_timestamp", message: `The ${config.timestampHeader} timestamp is outside the allowed ${tolerance}-second window.` };
    }
  }

  let replayId: string | undefined;
  if (config.replayIdHeader) {
    replayId = headerOf(headers, config.replayIdHeader)?.trim();
    if (!replayId) {
      return { ok: false, reason: "missing_replay_id", message: `Missing required replay ID header ${config.replayIdHeader}.` };
    }
  }

  const prefix = config.signaturePrefix ?? "";
  if (prefix && !rawSig.startsWith(prefix)) {
    return { ok: false, reason: "invalid_signature", message: `The ${sigHeaderName} header does not carry the expected prefix.` };
  }
  const givenDigest = prefix ? rawSig.slice(prefix.length) : rawSig;
  const encoding = config.encoding ?? "hex";
  const normalizedGiven = encoding === "hex" ? givenDigest.toLowerCase() : givenDigest;
  if (encoding === "hex" && !HEX_SHA256_RE.test(normalizedGiven)) {
    return { ok: false, reason: "invalid_signature", message: `The ${sigHeaderName} header does not contain a valid hex SHA-256 digest.` };
  }

  const timestampFormat = config.timestampPayloadFormat ?? "timestamp.raw";
  const signedBytes = config.timestampHeader && timestampFormat === "timestamp.raw" && rawTimestamp !== undefined
    ? Buffer.concat([Buffer.from(`${rawTimestamp}.`, "utf8"), rawBody])
    : rawBody;

  const givenBytes = Buffer.from(normalizedGiven, "utf8");
  for (const secret of secrets) {
    const expectedDigest = createHmac("sha256", Buffer.from(secret, "utf8")).update(signedBytes).digest(encoding);
    const expectedBytes = Buffer.from(encoding === "hex" ? expectedDigest.toLowerCase() : expectedDigest, "utf8");
    if (constantTimeEqualBytes(givenBytes, expectedBytes)) {
      return { ok: true, deliveryId: replayId ?? randomUUID(), ...(replayId ? { replayId } : {}) };
    }
  }
  return { ok: false, reason: "invalid_signature", message: `The ${sigHeaderName} signature did not match.` };
}

/**
 * Reads an HTTP body stream while enforcing `maxBytes` incrementally so oversized payloads are
 * rejected with 413 Payload Too Large before buffering unbounded bytes in memory.
 */
export async function readBodyWithLimit(
  source: Readable | Buffer | string | undefined,
  contentLengthHeader: string | undefined,
  maxBytes: number,
): Promise<{ ok: true; buffer: Buffer } | { ok: false; bytesRead: number }> {
  const effectiveMax = Math.min(Math.max(1, maxBytes), MAX_WEBHOOK_BODY_BYTES);
  if (contentLengthHeader !== undefined) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > effectiveMax) {
      if (source && typeof source === "object" && "pause" in source && typeof source.pause === "function") {
        source.pause();
      }
      return { ok: false, bytesRead: declared };
    }
  }
  if (source === undefined) return { ok: true, buffer: Buffer.alloc(0) };
  if (Buffer.isBuffer(source)) {
    return source.length > effectiveMax ? { ok: false, bytesRead: source.length } : { ok: true, buffer: source };
  }
  if (typeof source === "string") {
    const buf = Buffer.from(source, "utf8");
    return buf.length > effectiveMax ? { ok: false, bytesRead: buf.length } : { ok: true, buffer: buf };
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of source) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > effectiveMax) {
      chunks.length = 0;
      return { ok: false, bytesRead: total };
    }
    chunks.push(buf);
  }
  return { ok: true, buffer: Buffer.concat(chunks) };
}

/**
 * Bounded LRU sliding-window (60-second) rate limiter for per-webhook and per-IP caps.
 * Enforces a hard `maxBuckets` ceiling with expired-entry sweeps and oldest-entry eviction to prevent memory OOM.
 */
export class WebhookRateLimiter {
  private readonly buckets = new Map<string, number[]>();
  private lastSweep = 0;
  private sweeps = 0;
  private readonly windowMs = 60_000;
  private readonly sweepCooldownMs = 5_000;
  private readonly maxBuckets: number;

  constructor(maxBuckets = DEFAULT_MAX_RATE_LIMIT_BUCKETS) {
    this.maxBuckets = Math.max(1, maxBuckets);
  }

  get size(): number {
    return this.buckets.size;
  }

  get sweepCount(): number {
    return this.sweeps;
  }

  private sweep(cutoff: number, nowMs: number): void {
    this.lastSweep = nowMs;
    this.sweeps += 1;
    for (const [bucketKey, stamps] of this.buckets) {
      const fresh = stamps.filter((t) => t > cutoff);
      if (fresh.length) this.buckets.set(bucketKey, fresh);
      else this.buckets.delete(bucketKey);
    }
  }

  check(key: string, limit: number, nowMs: number): { allowed: true } | { allowed: false; retryAfterSeconds: number } {
    const cutoff = nowMs - this.windowMs;
    if (
      nowMs - this.lastSweep > this.windowMs
      || (this.buckets.size >= this.maxBuckets && nowMs - this.lastSweep >= this.sweepCooldownMs)
    ) {
      this.sweep(cutoff, nowMs);
    }
    const existing = this.buckets.get(key);
    const active = existing ? existing.filter((t) => t > cutoff) : [];
    if (existing) {
      // Refresh LRU insertion order.
      this.buckets.delete(key);
    } else {
      while (this.buckets.size >= this.maxBuckets) {
        const oldestKey = this.buckets.keys().next().value;
        if (oldestKey === undefined) break;
        this.buckets.delete(oldestKey);
      }
    }
    if (active.length >= limit) {
      this.buckets.set(key, active);
      const oldest = active[0] ?? nowMs;
      const retryAfterSeconds = Math.max(1, Math.ceil((oldest + this.windowMs - nowMs) / 1000));
      return { allowed: false, retryAfterSeconds };
    }
    active.push(nowMs);
    this.buckets.set(key, active);
    return { allowed: true };
  }

  reset(): void {
    this.buckets.clear();
    this.lastSweep = 0;
    this.sweeps = 0;
  }
}

/**
 * Resolves the real client IP for per-IP rate limiting safely behind reverse proxies:
 * only when the peer socket matches `isTrustedProxy` does it walk `X-Forwarded-For` right-to-left
 * and pick the rightmost untrusted hop; untrusted peers cannot spoof `X-Forwarded-For`.
 */
export function resolveWebhookClientIp(
  socketRemoteAddress: string | undefined,
  xForwardedFor: string | string[] | undefined,
  fallbackIp: string | undefined,
  isTrustedProxy: (remoteAddress: string | undefined) => boolean,
): string {
  const peer = socketRemoteAddress?.trim();
  if (peer && isTrustedProxy(peer)) {
    const raw = Array.isArray(xForwardedFor) ? xForwardedFor.join(",") : typeof xForwardedFor === "string" ? xForwardedFor : "";
    const hops = raw.split(",").map((part) => part.trim()).filter(Boolean);
    for (let i = hops.length - 1; i >= 0; i--) {
      if (!isTrustedProxy(hops[i])) return hops[i];
    }
    if (hops.length) return hops[0];
  }
  return peer || fallbackIp?.trim() || "unknown";
}

/** Checks parsed JSON payload depth and rejects prototype-pollution keys. */
function payloadStructureProblem(value: unknown, depth = 0, path = "/"): string | undefined {
  if (depth > MAX_PAYLOAD_DATA_DEPTH) {
    return `Payload exceeds maximum nesting depth of ${MAX_PAYLOAD_DATA_DEPTH} at ${path}.`;
  }
  if (!value || typeof value !== "object") return undefined;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const problem = payloadStructureProblem(value[i], depth + 1, `${path}${i}/`);
      if (problem) return problem;
    }
    return undefined;
  }
  for (const key of Object.getOwnPropertyNames(value)) {
    if (FORBIDDEN_PAYLOAD_KEYS.has(key)) {
      return `Payload contains a forbidden property name (${key}) at ${path}.`;
    }
    const problem = payloadStructureProblem((value as Record<string, unknown>)[key], depth + 1, `${path}${key}/`);
    if (problem) return problem;
  }
  return undefined;
}

const payloadAjv = new Ajv({ allErrors: true, allowUnionTypes: true, strict: false, addUsedSchema: false });
const compiledSchemaCache = new Map<string, ValidateFunction>();

function compilePayloadSchema(schema: JsonSchema): ValidateFunction {
  const key = JSON.stringify(schema);
  const cached = compiledSchemaCache.get(key);
  if (cached) return cached;
  const validator = payloadAjv.compile(schema);
  if (compiledSchemaCache.size >= MAX_COMPILED_SCHEMAS) {
    const oldest = compiledSchemaCache.keys().next().value;
    if (oldest !== undefined) compiledSchemaCache.delete(oldest);
  }
  compiledSchemaCache.set(key, validator);
  return validator;
}

/** Parses raw JSON bytes and validates them against the webhook's declared JSON Schema. */
export function validateWebhookPayload(
  rawBody: Buffer,
  schema: JsonSchema,
): { ok: true; payload: unknown } | { ok: false; reason: "invalid_json" | "schema_validation_failed"; message: string; issues: IncomingWebhookValidationIssue[] } {
  const text = rawBody.toString("utf8");
  if (!text.trim()) {
    return {
      ok: false,
      reason: "invalid_json",
      message: "Webhook payload must be a non-empty JSON value.",
      issues: [{ path: "/", keyword: "json", message: "Request body is empty." }],
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    return {
      ok: false,
      reason: "invalid_json",
      message: `Webhook payload is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
      issues: [{ path: "/", keyword: "json", message: error instanceof Error ? error.message : "Invalid JSON." }],
    };
  }
  const structureIssue = payloadStructureProblem(parsed);
  if (structureIssue) {
    return {
      ok: false,
      reason: "schema_validation_failed",
      message: structureIssue,
      issues: [{ path: "/", keyword: "structure", message: structureIssue }],
    };
  }
  let validator: ValidateFunction;
  try {
    validator = compilePayloadSchema(schema);
  } catch (error) {
    return {
      ok: false,
      reason: "schema_validation_failed",
      message: `Webhook payload schema is invalid: ${error instanceof Error ? error.message : String(error)}`,
      issues: [{ path: "/", keyword: "schema", message: error instanceof Error ? error.message : "Invalid schema." }],
    };
  }
  if (!validator(parsed)) {
    const issues: IncomingWebhookValidationIssue[] = (validator.errors ?? []).map((err) => ({
      path: err.instancePath || "/",
      keyword: err.keyword,
      message: err.message ?? "failed validation",
    }));
    return {
      ok: false,
      reason: "schema_validation_failed",
      message: `Webhook payload failed schema validation: ${payloadAjv.errorsText(validator.errors, { dataVar: "payload" })}.`,
      issues,
    };
  }
  return { ok: true, payload: parsed };
}

function normalizeProviderConfig(mode: IncomingWebhookHmacMode, raw: Partial<ProviderHmacConfig> | undefined): ProviderHmacConfig | Record<string, never> {
  if (mode === "standard_webhooks") return {};
  const signatureHeader = raw?.signatureHeader?.trim() ?? "";
  if (!signatureHeader || !HEADER_NAME_RE.test(signatureHeader)) {
    throw new WorkspaceError("invalid_input", "Provider HMAC mode requires a valid hmacConfig.signatureHeader (for example X-Hub-Signature-256).");
  }
  const encoding = raw?.encoding ?? "hex";
  if (encoding !== "hex" && encoding !== "base64") {
    throw new WorkspaceError("invalid_input", "hmacConfig.encoding must be hex or base64.");
  }
  const timestampHeader = raw?.timestampHeader?.trim() || undefined;
  if (timestampHeader && !HEADER_NAME_RE.test(timestampHeader)) {
    throw new WorkspaceError("invalid_input", "hmacConfig.timestampHeader must be a valid HTTP header name.");
  }
  const replayIdHeader = raw?.replayIdHeader?.trim() || undefined;
  if (replayIdHeader && !HEADER_NAME_RE.test(replayIdHeader)) {
    throw new WorkspaceError("invalid_input", "hmacConfig.replayIdHeader must be a valid HTTP header name.");
  }
  const toleranceSeconds = raw?.toleranceSeconds;
  if (toleranceSeconds !== undefined && (!Number.isInteger(toleranceSeconds) || toleranceSeconds < 1 || toleranceSeconds > MAX_TIMESTAMP_TOLERANCE_SECONDS)) {
    throw new WorkspaceError("invalid_input", `hmacConfig.toleranceSeconds must be an integer between 1 and ${MAX_TIMESTAMP_TOLERANCE_SECONDS}.`);
  }
  const signaturePrefix = raw?.signaturePrefix !== undefined && raw.signaturePrefix !== "" ? raw.signaturePrefix : undefined;
  const timestampPayloadFormat = raw?.timestampPayloadFormat;
  if (timestampPayloadFormat !== undefined && timestampPayloadFormat !== "raw" && timestampPayloadFormat !== "timestamp.raw") {
    throw new WorkspaceError("invalid_input", "hmacConfig.timestampPayloadFormat must be raw or timestamp.raw.");
  }
  const effectiveTimestampFormat = timestampHeader ? (timestampPayloadFormat ?? "timestamp.raw") : undefined;
  return {
    signatureHeader,
    encoding,
    ...(signaturePrefix !== undefined ? { signaturePrefix } : {}),
    ...(timestampHeader ? { timestampHeader } : {}),
    ...(effectiveTimestampFormat ? { timestampPayloadFormat: effectiveTimestampFormat } : {}),
    ...(timestampHeader && toleranceSeconds !== undefined ? { toleranceSeconds } : {}),
    ...(replayIdHeader ? { replayIdHeader } : {}),
  };
}

function validateAndCompileSchema(raw: unknown): JsonSchema {
  const schema = (raw ?? { type: "object" }) as JsonSchema;
  const problem = payloadSchemaProblem(schema);
  if (problem) throw new WorkspaceError("invalid_input", problem);
  try {
    compilePayloadSchema(schema);
  } catch (error) {
    throw new WorkspaceError("invalid_input", `Invalid JSON Schema: ${error instanceof Error ? error.message : String(error)}`);
  }
  return structuredClone(schema);
}

export interface IncomingWebhooksOptions {
  repository: AutomationRepository;
  secrets: SecretStore;
  events: Events;
  configuration?: ConfigurationService;
  audit?: AuditRepository;
  memberships?: Pick<Memberships, "membership">;
  serviceAccounts?: ServiceAccounts;
  adminPrivileges?: () => AdminPrivilegeService | undefined;
  flows: {
    visible(context: ExecutionContext, id: string): Promise<{ flow: DocumentFlow }>;
    editable(context: ExecutionContext, id: string): Promise<{ flow: DocumentFlow }>;
  };
  runner: {
    startIncomingWebhook(store: AutomationRepository, flow: DocumentFlow, run: DocumentRun, runsPerDay: number, traceparent?: string): Promise<{ state: "started" | "day" | "duplicate"; taskId?: string }>;
  };
  limits(workspace: string): Promise<{ runsPerDay: number }>;
  origin(): string;
  on?(workspace: string): Promise<boolean>;
  ipRateLimitPerMinute?: number;
  maxIpBuckets?: number;
  maxWebhookBuckets?: number;
  traces?: CrossSystemTracesRepository;
  now?(): number;
}

type CreateWebhookInput = {
  flowId: string;
  hmacMode?: IncomingWebhookHmacMode;
  hmacConfig?: Partial<ProviderHmacConfig>;
  payloadSchema?: JsonSchema;
  maxBodyBytes?: number;
  rateLimitPerMinute?: number;
  runAsKind?: IncomingWebhookRunAsKind;
  runAsId?: string;
  enabled?: boolean;
};

type UpdateWebhookInput = {
  id: string;
  hmacMode?: IncomingWebhookHmacMode;
  hmacConfig?: Partial<ProviderHmacConfig>;
  payloadSchema?: JsonSchema;
  maxBodyBytes?: number;
  rateLimitPerMinute?: number;
  runAsKind?: IncomingWebhookRunAsKind;
  runAsId?: string;
  enabled?: boolean;
};

export interface IncomingWebhookHttpResult {
  status: number;
  headers?: Record<string, string>;
  body: Record<string, unknown>;
}

export function startIncomingWebhooks(options: IncomingWebhooksOptions) {
  const { repository, secrets, events, configuration, audit, memberships, serviceAccounts, flows, runner } = options;
  const now = options.now ?? Date.now;
  const ipRateLimit = options.ipRateLimitPerMinute ?? DEFAULT_WEBHOOK_IP_RATE_LIMIT_PER_MINUTE;
  const ipLimiter = new WebhookRateLimiter(options.maxIpBuckets ?? DEFAULT_MAX_RATE_LIMIT_BUCKETS);
  const webhookLimiter = new WebhookRateLimiter(options.maxWebhookBuckets ?? DEFAULT_MAX_RATE_LIMIT_BUCKETS);

  const forget = async (ref: string | undefined) => { if (ref) await secrets.write("", ref).catch(() => undefined); };
  const systemContext = (workspace: string): ExecutionContext => ({
    workspace,
    actor: SYSTEM_ACTOR,
    scopes: [],
    channel: "automation",
    requestId: randomUUID(),
  });

  // Audit organization / department policy changes on `automation.incomingWebhooks.enabled`.
  configuration?.onChange("automation", async (scope, at, settings, _reader, ctx) => {
    const changed = settings.find((entry) => entry.key === INCOMING_WEBHOOKS_ENABLED_SETTING);
    if (!changed || !at.organization) return;
    await audit?.add({
      id: randomUUID(),
      workspace: at.organization,
      at: now(),
      actor: ctx?.actor ?? SYSTEM_ACTOR,
      channel: ctx?.channel ?? "http",
      capability: "automation.webhook.policy.changed",
      outcome: "done",
      requestId: ctx?.requestId ?? randomUUID(),
      operation: {
        service: "automation",
        resource: { workspace: at.organization, type: "workspace.setting", id: INCOMING_WEBHOOKS_ENABLED_SETTING },
        ending: `${scope}:${changed.state.value === false ? "disabled" : changed.state.value === true ? "enabled" : "inherited"}`,
      },
    }).catch(() => undefined);
  });

  /** Resolves whether incoming webhooks are enabled by organization & department policy for `ownerUserId`. */
  async function policyFor(
    workspace: string,
    ownerUserId?: string,
    runAsKind?: IncomingWebhookRunAsKind,
  ): Promise<{ allowed: boolean; reason?: string }> {
    if (!configuration) return { allowed: true };
    const effective = await configuration.resolve(INCOMING_WEBHOOKS_ENABLED_SETTING, {
      organization: workspace,
      ...(ownerUserId ? { user: ownerUserId } : {}),
    });
    if (effective.value === false) {
      const reason = effective.source === "department"
        ? "Incoming webhooks are disabled for this department by policy (automation.incomingWebhooks.enabled)."
        : "Incoming webhooks are disabled for this organization by policy (automation.incomingWebhooks.enabled).";
      return { allowed: false, reason };
    }
    if (runAsKind === "service_account") {
      const orgEffective = await configuration.resolve(INCOMING_WEBHOOKS_ENABLED_SETTING, { organization: workspace });
      if (orgEffective.value === false) {
        return {
          allowed: false,
          reason: "Incoming webhooks are disabled for this organization by policy (automation.incomingWebhooks.enabled).",
        };
      }
    }
    return { allowed: true };
  }

  async function recordAudit(
    context: ExecutionContext,
    capability: string,
    outcome: "done" | ErrorCode,
    info: { webhookId?: string; flowId?: string; runId?: string; onBehalfOf?: string; ending?: string },
  ) {
    await audit?.add({
      id: randomUUID(),
      workspace: context.workspace,
      at: now(),
      actor: context.actor,
      channel: context.channel,
      capability,
      outcome,
      requestId: context.requestId,
      ...(context.correlationId ? { correlationId: context.correlationId } : {}),
      operation: {
        service: "automation",
        ...(info.onBehalfOf ? { onBehalfOf: info.onBehalfOf } : {}),
        ...(info.webhookId ? { resource: { workspace: context.workspace, type: "automation.webhook", id: info.webhookId } } : {}),
        ...(info.flowId ? { parent: { workspace: context.workspace, type: "automation.flow", id: info.flowId } } : {}),
        ...(info.ending ? { ending: info.ending } : {}),
      },
    }).catch(() => undefined);
  }

  /**
   * Resolves and strictly authorizes the execution identity for creating or updating a webhook.
   * Security invariant: NEVER lets any caller bind another human user or admin; `owner` requires
   * `context.actor.id === flow.owner.id`, and `service_account` requires an org administrator
   * naming an active service account belonging to this organization.
   */
  async function authorizeRunAs(
    context: ExecutionContext,
    flow: DocumentFlow,
    runAsKind: IncomingWebhookRunAsKind,
    requestedRunAsId?: string,
  ): Promise<{ runAsKind: IncomingWebhookRunAsKind; runAsId: string; runAsName: string }> {
    if (runAsKind === "owner") {
      if (context.actor.kind !== "person" || context.role === "guest") {
        throw new WorkspaceError("forbidden", "Only an active organization member who owns the flow can bind an incoming webhook to run as the flow owner.");
      }
      if (flow.owner.id !== context.actor.id) {
        throw new WorkspaceError("forbidden", "Only the flow's owner can bind an incoming webhook to run as the flow owner. Make a copy of the flow to own it.");
      }
      if (requestedRunAsId !== undefined && requestedRunAsId !== flow.owner.id) {
        throw new WorkspaceError("forbidden", "An owner-bound incoming webhook always runs as the flow owner and cannot be bound to another user or administrator.");
      }
      return { runAsKind: "owner", runAsId: flow.owner.id, runAsName: flow.owner.name };
    }
    // service_account
    if (!(await canAdministerFlows(context))) {
      throw new WorkspaceError("forbidden", "Only administrators with Flows or Services privileges can bind an incoming webhook to run as a service account.");
    }
    const targetId = requestedRunAsId?.trim();
    if (!targetId) {
      throw new WorkspaceError("invalid_input", "Choose an active organization service account (runAsId) when runAsKind is service_account.");
    }
    const account = await serviceAccounts?.of(targetId);
    if (!account || account.workspace !== context.workspace) {
      throw new WorkspaceError("not_found", "There is no such service account in this organization.");
    }
    if (!account.active) {
      throw new WorkspaceError("precondition_failed", `The service account ${account.name} is turned off.`);
    }
    return { runAsKind: "service_account", runAsId: account.id, runAsName: account.name };
  }

  const FLOW_ADMIN_PRIVILEGES = ["automation.flows.manage", "admin.services.manage"] as const;

  async function canAdministerFlows(context: ExecutionContext): Promise<boolean> {
    if (context.role === "guest" || context.actor.kind === "service") return false;
    const privs = options.adminPrivileges?.();
    if (privs) {
      const scope = await privs.scopeForPrivileges(context, FLOW_ADMIN_PRIVILEGES).catch(() => undefined);
      return scope?.mode === "organization";
    }
    const grant = grantedAdminPrivilege(context);
    if (grant?.mode === "organization" && FLOW_ADMIN_PRIVILEGES.includes(grant.privilegeId as typeof FLOW_ADMIN_PRIVILEGES[number])) {
      return true;
    }
    return isUnrestrictedOrgAdmin(context);
  }

  /**
   * Ensures caller may mutate an existing webhook:
   * - `disable` / `delete`: administrators with `automation.flows.manage` / `admin.services.manage` may shut down or delete any webhook in the workspace
   *   even on private unshared flows; post-handover flow owners may delete orphaned owner-bound webhooks.
   * - `edit` (including rotation & re-enabling): strictly requires editable flow access and matching authority
   *   (active flow owner matching `webhook.runAsId` for owner-bound, or flows/services admin for service_account).
   */
  async function authorizeManage(
    context: ExecutionContext,
    webhook: StoredIncomingWebhook,
    mode: "edit" | "disable" | "delete",
  ): Promise<DocumentFlow | undefined> {
    const isAdmin = await canAdministerFlows(context);
    if ((mode === "disable" || mode === "delete") && isAdmin) {
      return repository.documentFlow(context.workspace, webhook.flowId);
    }
    const { flow } = await flows.editable(context, webhook.flowId);
    if (webhook.runAsKind === "service_account") {
      if (!isAdmin) {
        throw new WorkspaceError("forbidden", "Only administrators with Flows or Services privileges can manage an incoming webhook bound to a service account.");
      }
      return flow;
    }
    if (context.role === "guest") {
      throw new WorkspaceError("forbidden", "Guests cannot manage incoming webhooks.");
    }
    if (mode === "delete" && (webhook.runAsId === context.actor.id || flow.owner.id === context.actor.id)) {
      return flow;
    }
    if (webhook.runAsId !== context.actor.id || flow.owner.id !== context.actor.id) {
      throw new WorkspaceError("forbidden", "Only the flow owner bound to this incoming webhook can modify or rotate it.");
    }
    return flow;
  }

  type FlowBindingCheck =
    | { ok: true; flow: DocumentFlow; activeRevision: number }
    | { ok: false; status: number; code: ErrorCode; reason: string; message: string };

  /**
   * Verifies that the bound flow is enabled, that its active revision was enabled by the exact execution
   * identity bound to this webhook (preventing shared-editor privilege escalation), and that the active
   * revision still declares an incoming-webhook starter. Called both on pre-check and inside the atomic
   * run-queueing transaction to prevent TOCTOU races.
   */
  async function verifyActiveFlowBinding(
    store: AutomationRepository,
    webhook: StoredIncomingWebhook,
    flow: DocumentFlow | undefined,
  ): Promise<FlowBindingCheck> {
    if (!flow || !flow.enabled || flow.activeRevision === undefined) {
      return { ok: false, status: 409, code: "precondition_failed", reason: "flow_off", message: "The flow bound to this incoming webhook is turned off." };
    }
    if (webhook.runAsKind === "owner") {
      const enabledKind = flow.enabledBy?.kind ?? "person";
      if (enabledKind !== "person" || flow.enabledBy?.id !== flow.owner.id || flow.enabledBy?.id !== webhook.runAsId) {
        return {
          ok: false,
          status: 403,
          code: "forbidden",
          reason: "activation_mismatch",
          message: "The active revision of this flow was not enabled by the webhook's bound owner.",
        };
      }
    } else {
      if (flow.enabledBy?.kind !== "service" || flow.enabledBy.id !== webhook.runAsId) {
        return {
          ok: false,
          status: 403,
          code: "forbidden",
          reason: "activation_mismatch",
          message: "The active revision of this flow is not enabled to run as the webhook's bound service account.",
        };
      }
    }
    const revision = await store.revision(webhook.workspace, webhook.flowId, flow.activeRevision);
    if (!revision || !startsOnIncomingWebhook(revision.definition)) {
      return {
        ok: false,
        status: 409,
        code: "precondition_failed",
        reason: "starter_changed",
        message: "The active revision of this flow no longer uses an incoming-webhook starter.",
      };
    }
    return { ok: true, flow, activeRevision: flow.activeRevision };
  }

  function toView(webhook: StoredIncomingWebhook, policy?: { allowed: boolean; reason?: string }): IncomingWebhookView {
    return {
      id: webhook.id,
      flowId: webhook.flowId,
      url: `${options.origin()}${INCOMING_WEBHOOK_ROUTE}/${webhook.token}`,
      hmacMode: webhook.hmacMode,
      hmacConfig: webhook.hmacConfig,
      payloadSchema: webhook.payloadSchema,
      maxBodyBytes: webhook.maxBodyBytes,
      rateLimitPerMinute: webhook.rateLimitPerMinute,
      runAsKind: webhook.runAsKind,
      runAsId: webhook.runAsId,
      runAsName: webhook.runAsName,
      enabled: webhook.enabled,
      secretConfigured: Boolean(webhook.secretRef),
      createdBy: webhook.createdBy,
      createdAt: webhook.createdAt,
      updatedAt: webhook.updatedAt,
      ...(webhook.rotatedAt !== undefined ? { rotatedAt: webhook.rotatedAt } : {}),
      ...(webhook.lastTriggeredAt !== undefined ? { lastTriggeredAt: webhook.lastTriggeredAt } : {}),
      ...(policy ? { policyAllowed: policy.allowed, ...(policy.reason ? { policyReason: policy.reason } : {}) } : {}),
    };
  }

  async function verifyStarter(context: ExecutionContext, definition: FlowDocument, flowId?: string): Promise<FlowFinding[]> {
    if (!startsOnIncomingWebhook(definition)) return [];
    const findings: FlowFinding[] = [];
    const policy = await policyFor(context.workspace, context.actor.kind === "person" ? context.actor.id : undefined);
    if (!policy.allowed) {
      findings.push({
        severity: "error",
        code: "incoming_webhook_disabled",
        message: policy.reason ?? "Incoming webhooks are disabled by policy.",
        fix: "Ask an administrator to enable automation.incomingWebhooks.enabled for your organization or department.",
        pointer: `/document/metadata/${INCOMING_WEBHOOK_STARTER_KEY}`,
      });
    }
    if (definition.schedule !== undefined) {
      findings.push({
        severity: "error",
        code: "incoming_webhook_schedule",
        message: "An incoming-webhook flow cannot also declare a schedule or event starter.",
        fix: "Remove the schedule or switch the starter.",
        pointer: "/schedule",
      });
    }
    const schema = definition.input?.schema?.document;
    if (schema !== undefined) {
      const problem = payloadSchemaProblem(schema);
      if (problem) {
        findings.push({
          severity: "error",
          code: "incoming_webhook_schema_invalid",
          message: problem,
          fix: "Provide a valid, bounded JSON Schema for the expected webhook payload.",
          pointer: "/input",
        });
      }
    }
    if (flowId) {
      const attached = await repository.incomingWebhooks(context.workspace, { flowId });
      if (!attached.length) {
        findings.push({
          severity: "warning",
          code: "incoming_webhook_unconfigured",
          message: "No incoming-webhook URL has been created for this flow yet.",
          fix: "Open the Starter card and create a webhook endpoint to get its URL and signing secret.",
          pointer: `/document/metadata/${INCOMING_WEBHOOK_STARTER_KEY}`,
        });
      }
    }
    return findings;
  }

  /** Removes and forgets sealed secrets for every incoming webhook bound to a deleted flow. */
  async function removeForFlow(workspace: string, flowId: string): Promise<void> {
    const removed = await repository.removeIncomingWebhooksForFlow(workspace, flowId);
    for (const entry of removed) {
      await forget(entry.secretRef);
      await forget(entry.previousSecretRef);
    }
  }

  /**
   * Handles `POST /workspace-api/automation/incoming/:token` without Open Workspace authentication.
   * Enforces: per-IP rate limit -> constant-time token lookup -> per-webhook rate limit ->
   * org/department enablement policy -> streaming body size limit (413) -> constant-time HMAC
   * verification & replay protection (401) -> JSON Schema validation (400) -> live execution
   * identity verification -> atomic run queueing (202).
   */
  async function receive(
    token: string,
    headers: HeaderMap,
    bodySource: Readable | Buffer | string | undefined,
    clientIp: string,
  ): Promise<IncomingWebhookHttpResult> {
    const at = now();
    let bodyConsumed = false;
    const stopReading = () => {
      if (!bodyConsumed && bodySource && typeof bodySource === "object" && "pause" in bodySource && typeof bodySource.pause === "function") {
        bodySource.pause();
      }
    };
    const closeHeaders = (extra?: Record<string, string>): Record<string, string> | undefined => {
      if (!bodyConsumed) return { ...(extra ?? {}), connection: "close" };
      return extra;
    };

    // 1. Per-IP rate limit (isolated bucket pool) before expensive DB or crypto work.
    const normalizedIp = clientIp?.trim() || "unknown";
    const ipCheck = ipLimiter.check(`ip:${normalizedIp}`, ipRateLimit, at);
    if (!ipCheck.allowed) {
      stopReading();
      return {
        status: 429,
        headers: { "retry-after": String(ipCheck.retryAfterSeconds), connection: "close" },
        body: {
          code: "rate_limited",
          message: "Too many incoming webhook requests from this IP address. Retry later.",
          retryAfterSeconds: ipCheck.retryAfterSeconds,
        },
      };
    }

    // 2. Token lookup by SHA-256 hash + constant-time verification of the opaque token bytes.
    if (!token || token.length < 16 || token.length > 160) {
      stopReading();
      return { status: 404, headers: { connection: "close" }, body: { code: "not_found", message: "There is no such incoming webhook." } };
    }
    const webhook = await repository.incomingWebhookByTokenHash(sha256Hex(token));
    if (!webhook || !constantTimeEqualText(webhook.token, token)) {
      stopReading();
      return { status: 404, headers: { connection: "close" }, body: { code: "not_found", message: "There is no such incoming webhook." } };
    }

    const sysCtx = systemContext(webhook.workspace);
    const reject = async (
      status: number,
      code: ErrorCode,
      reason: string,
      message: string,
      extra?: { headers?: Record<string, string>; detail?: Record<string, unknown> },
    ): Promise<IncomingWebhookHttpResult> => {
      stopReading();
      await recordAudit(sysCtx, "automation.webhook.receive", code, {
        webhookId: webhook.id,
        flowId: webhook.flowId,
        onBehalfOf: webhook.runAsId,
        ending: reason,
      });
      await events.publish(sysCtx, incomingWebhookEvents.rejected.type, {
        webhookId: webhook.id,
        flowId: webhook.flowId,
        reason,
        status,
      }, { subject: webhook.id }).catch(() => undefined);
      const replyHeaders = closeHeaders(extra?.headers);
      return {
        status,
        ...(replyHeaders ? { headers: replyHeaders } : {}),
        body: { code, message, ...(extra?.detail ? { detail: extra.detail } : {}) },
      };
    };

    // 3. Per-webhook rate limit (separate pool from IP limiter so IP floods cannot evict webhook buckets).
    const hookCheck = webhookLimiter.check(`webhook:${webhook.id}`, webhook.rateLimitPerMinute, at);
    if (!hookCheck.allowed) {
      return reject(
        429,
        "rate_limited",
        "rate_limited",
        `Rate limit of ${webhook.rateLimitPerMinute} requests per minute exceeded for this incoming webhook.`,
        { headers: { "retry-after": String(hookCheck.retryAfterSeconds) }, detail: { retryAfterSeconds: hookCheck.retryAfterSeconds } },
      );
    }

    // 4. Module enablement, Org / per-department policy, webhook enabled & active flow binding check.
    if (options.on && !await options.on(webhook.workspace)) {
      return reject(403, "not_enabled", "module_off", "The organization has turned Flows off.");
    }
    const flow = await repository.documentFlow(webhook.workspace, webhook.flowId);
    const policyUserId = flow?.owner.id ?? (webhook.runAsKind === "owner" ? webhook.runAsId : webhook.createdBy);
    const policy = await policyFor(webhook.workspace, policyUserId, webhook.runAsKind);
    if (!policy.allowed) {
      return reject(403, "forbidden", "policy_disabled", policy.reason ?? "Incoming webhooks are disabled by policy.");
    }
    if (!webhook.enabled) {
      return reject(403, "forbidden", "webhook_disabled", "This incoming webhook is disabled.");
    }
    const binding = await verifyActiveFlowBinding(repository, webhook, flow);
    if (!binding.ok) {
      return reject(binding.status, binding.code, binding.reason, binding.message);
    }

    // 5. Streaming body read with strict `maxBodyBytes` enforcement BEFORE unbounded buffering.
    const maxBytes = Math.min(webhook.maxBodyBytes, MAX_WEBHOOK_BODY_BYTES);
    const contentLength = headerOf(headers, "content-length");
    const bodyResult = await readBodyWithLimit(bodySource, contentLength, maxBytes);
    if (!bodyResult.ok) {
      return reject(413, "invalid_input", "payload_too_large", `Request body exceeds the maximum allowed size of ${maxBytes} bytes.`, {
        headers: { connection: "close" },
      });
    }
    bodyConsumed = true;
    const rawBody = bodyResult.buffer;

    // 6. Strict constant-time HMAC signature verification BEFORE JSON parsing or flow execution.
    const refs = [
      webhook.secretRef,
      ...(webhook.previousSecretRef && (webhook.previousSecretUntil ?? 0) > at ? [webhook.previousSecretRef] : []),
    ];
    const openedSecrets = (await Promise.all(refs.map((ref) => secrets.read(ref)))).filter((value): value is string => Boolean(value));
    if (!openedSecrets.length) {
      return reject(401, "unauthenticated", "secret_unavailable", "This incoming webhook's signing secret is unavailable. Rotate the secret and try again.");
    }
    const sigResult = webhook.hmacMode === "standard_webhooks"
      ? verifyStandardWebhooksSignature(openedSecrets, headers, rawBody, at)
      : verifyProviderHmacSignature(openedSecrets, webhook.hmacConfig as ProviderHmacConfig, headers, rawBody, at);
    if (!sigResult.ok) {
      return reject(401, "unauthenticated", sigResult.reason, sigResult.message);
    }

    // 7. Replay protection (Standard Webhooks `webhook-id` or configured provider replayIdHeader) with window-matched TTL.
    if (sigResult.replayId) {
      const providerCfg = webhook.hmacConfig as Partial<ProviderHmacConfig>;
      const replayTtlMs = webhook.hmacMode === "standard_webhooks"
        ? REPLAY_TTL_MS
        : providerCfg.timestampHeader
          ? Math.max(REPLAY_TTL_MS, ((providerCfg.toleranceSeconds ?? DEFAULT_TIMESTAMP_TOLERANCE_SECONDS) * 2 + 300) * 1000)
          : NO_TIMESTAMP_REPLAY_TTL_MS;
      const fresh = await repository.claimIncomingWebhookReplay(
        webhook.workspace,
        webhook.id,
        sigResult.replayId,
        at,
        at + replayTtlMs,
      );
      if (!fresh) {
        return reject(401, "unauthenticated", "replayed_webhook_id", "This webhook delivery ID has already been processed (replay rejected).");
      }
    }

    // 8. Native CloudEvents 1.0 detection (structured JSON or binary `ce-*` headers) + payload JSON Schema validation BEFORE starting any run.
    const cloudEvent = parseCloudEventsIntake(headers, rawBody);
    if (cloudEvent.kind === "invalid") {
      return reject(400, "invalid_input", cloudEvent.reason, cloudEvent.message);
    }
    const ceMeta = cloudEvent.kind === "cloudevent" ? cloudEvent.metadata : undefined;
    let validated = validateWebhookPayload(
      cloudEvent.kind === "cloudevent" ? cloudEvent.dataRawBuffer : rawBody,
      webhook.payloadSchema,
    );
    const schemaTargetsEnvelope = Boolean(
      webhook.payloadSchema
      && typeof webhook.payloadSchema === "object"
      && (
        (webhook.payloadSchema.properties && typeof webhook.payloadSchema.properties === "object" && Object.hasOwn(webhook.payloadSchema.properties, "specversion"))
        || (Array.isArray(webhook.payloadSchema.required) && webhook.payloadSchema.required.includes("specversion"))
      ),
    );
    if (!validated.ok && cloudEvent.kind === "cloudevent" && cloudEvent.structuredEnvelopeRaw && schemaTargetsEnvelope) {
      const envelopeValidated = validateWebhookPayload(cloudEvent.structuredEnvelopeRaw, webhook.payloadSchema);
      if (envelopeValidated.ok) validated = envelopeValidated;
    }
    if (!validated.ok) {
      return reject(400, "invalid_input", validated.reason, validated.message, { detail: { errors: validated.issues } });
    }

    // 9. Strict execution identity resolution & live standing check — NEVER the HTTP caller or a guest!
    let actor: RunActor;
    if (webhook.runAsKind === "service_account") {
      const account = await serviceAccounts?.of(webhook.runAsId);
      if (!account || account.workspace !== webhook.workspace || !account.active) {
        return reject(403, "forbidden", "service_account_inactive", "The service account bound to this incoming webhook is no longer active.");
      }
      actor = { id: account.id, name: account.name, kind: "service" };
    } else {
      if (webhook.runAsId !== binding.flow.owner.id) {
        return reject(403, "forbidden", "owner_mismatch", "This incoming webhook's owner no longer matches the flow's owner.");
      }
      if (memberships?.membership) {
        const membership = await memberships.membership(webhook.workspace, webhook.runAsId);
        if (!membership || membership.state !== "active" || membership.role === "guest") {
          return reject(403, "forbidden", "owner_inactive", "The owner bound to this incoming webhook is no longer an active organization member.");
        }
      }
      actor = { id: binding.flow.owner.id, name: binding.flow.owner.name, kind: "person" };
    }

    // 10. Queue the live flow run strictly as `actor` with validated payload as `$workflow.input`.
    // Re-verifies active flow binding (enabled, enabledBy identity match, incoming-webhook starter) inside the transaction.
    const inboundTrace = captureInboundTraceHeaders(headers);
    const effectiveInboundTraceparent = ceMeta?.traceparent ?? inboundTrace.traceparent;
    const runCorrelationId = inboundTrace.correlationId
      ?? ceMeta?.correlationId
      ?? sanitizeCorrelationId(ceMeta?.id)
      ?? randomUUID();
    const webhookTrace = createChildTraceparent({
      ...(effectiveInboundTraceparent ? { traceparent: effectiveInboundTraceparent } : {}),
      correlationId: runCorrelationId,
      spanSeed: ceMeta ? `cloudevents:${webhook.id}:${ceMeta.id}` : `webhook:${webhook.id}:${sigResult.deliveryId}`,
    });
    const tracedSysCtx: ExecutionContext = {
      ...sysCtx,
      correlationId: runCorrelationId,
      traceparent: webhookTrace.traceparent,
    };
    const { runsPerDay } = await options.limits(webhook.workspace);
    const runInput = ceMeta ? attachCloudEventsToFlowInput(validated.payload, ceMeta) : validated.payload;
    const run: DocumentRun = {
      id: randomUUID(),
      flow: binding.flow.id,
      workspace: webhook.workspace,
      revision: binding.activeRevision,
      mode: "live",
      state: "queued",
      at,
      event: ceMeta ? `cloudevents:${webhook.id}:${ceMeta.id}` : `webhook:${webhook.id}:${sigResult.deliveryId}`,
      correlationId: runCorrelationId,
      actor,
      input: runInput,
    };

    // Record the inbound webhook span BEFORE enqueueing the async flow task so the parent inbound span
    // is already persisted and ordered strictly before any downstream worker spans (Fix 7).
    await recordCrossSystemSpan(options.traces, events, tracedSysCtx, {
      traceId: webhookTrace.traceId,
      spanId: webhookTrace.spanId,
      ...(webhookTrace.parentSpanId ? { parentSpanId: webhookTrace.parentSpanId } : {}),
      correlationId: runCorrelationId,
      traceparent: webhookTrace.traceparent,
      direction: "inbound",
      channel: ceMeta ? "cloudevents" : "webhook",
      operationName: ceMeta ? `cloudevents:${ceMeta.type}` : `webhook.incoming:${webhook.id}`,
      flowRunId: run.id,
      status: "ok",
      startedAt: at,
      endedAt: now(),
      durationMs: Math.max(0, now() - at),
      sourceResourceType: "automation.webhook",
      sourceResourceId: webhook.id,
      metadata: {
        webhookId: webhook.id,
        flowId: binding.flow.id,
        deliveryId: sigResult.deliveryId,
        ...(effectiveInboundTraceparent ? { inboundTraceparent: effectiveInboundTraceparent } : {}),
        ...(ceMeta ? { cloudevents: ceMeta } : {}),
      },
    }).catch(() => undefined);

    const queued = await repository.atomically(async (store) => {
      const currentFlow = await store.documentFlow(webhook.workspace, webhook.flowId, "share");
      const currentBinding = await verifyActiveFlowBinding(store, webhook, currentFlow);
      if (!currentBinding.ok) {
        return { state: "binding_failed" as const, failure: currentBinding };
      }
      if (currentBinding.activeRevision !== binding.activeRevision) {
        return {
          state: "binding_failed" as const,
          failure: { ok: false as const, status: 409, code: "precondition_failed" as const, reason: "flow_changed", message: "The active revision of this flow changed concurrently. Retry delivery." },
        };
      }
      const started = await runner.startIncomingWebhook(store, currentBinding.flow, run, runsPerDay, webhookTrace.traceparent);
      if (started.state !== "started") return started;
      await store.recordIncomingWebhookTriggered(webhook.workspace, webhook.id, at);
      await events.publish(tracedSysCtx, incomingWebhookEvents.triggered.type, {
        webhookId: webhook.id,
        flowId: binding.flow.id,
        runId: run.id,
        deliveryId: sigResult.deliveryId,
      }, { subject: webhook.id });
      return started;
    });

    if (queued.state === "binding_failed") {
      return reject(queued.failure.status, queued.failure.code, queued.failure.reason, queued.failure.message);
    }
    if (queued.state === "day") {
      return reject(429, "rate_limited", "daily_limit", "This flow has reached its daily run limit.", { headers: { "retry-after": "60" } });
    }
    if (queued.state === "duplicate") {
      return reject(401, "unauthenticated", "replayed_webhook_id", "This webhook delivery ID has already been processed.");
    }

    await recordAudit(tracedSysCtx, "automation.webhook.receive", "done", {
      webhookId: webhook.id,
      flowId: binding.flow.id,
      runId: run.id,
      onBehalfOf: actor.id,
      ending: `${webhook.runAsKind}:${actor.id}`,
    });

    return {
      status: 202,
      body: {
        accepted: true,
        runId: run.id,
        taskId: queued.taskId,
        flowId: binding.flow.id,
        correlationId: runCorrelationId,
        traceparent: webhookTrace.traceparent,
        webhookId: webhook.id,
        ...(ceMeta ? { cloudevents: ceMeta } : {}),
      },
    };
  }

  // ---------------------------------------------------------------------------
  // Capabilities (HTTP, MCP, CLI)
  // ---------------------------------------------------------------------------
  const writeAvailability = (context: ExecutionContext): Availability => {
    if (context.role === "guest") {
      return { state: "not_enabled", reason: "Guests cannot create or manage incoming webhooks." };
    }
    if (context.actor.kind === "service" && !isUnrestrictedOrgAdmin(context)) {
      return { state: "not_enabled", reason: "Service accounts cannot create or manage incoming webhooks." };
    }
    return { state: "ready" };
  };
  const capability = <Input,>(
    definition: CapabilityDefinition,
    run: (input: Input, context: ExecutionContext) => unknown,
    availability?: Capability["availability"],
  ): Capability => ({
    definition,
    ...(availability ? { availability } : {}),
    run: run as Capability["run"],
  });
  const base = {
    version: 1,
    module: "automation",
    channels: ["http", "mcp", "cli"] as const,
    execution: "inline" as const,
    openWorld: false,
    leftOut: {
      automation: "Not a step of flows: incoming webhooks are starters configured on flows by people or programs, not called as steps.",
    },
  };
  const query = { ...base, kind: "query" as const, effect: "none" as const, idempotent: true, requires: { scopes: ["read" as const] } };
  const command = { ...base, kind: "command" as const, effect: "write" as const, requires: { scopes: ["write" as const] } };
  const ops = incomingWebhookOperations;

  const capabilities: Capability[] = [
    capability<CreateWebhookInput>({
      ...command,
      id: ops.create.id,
      idempotent: false,
      oneTimeResult: true,
      description: ops.create.description,
      input: ops.create.input,
      output: ops.create.output,
      acts: [{ act: "create", resource: "automation.webhook", undo: ops.delete.id }],
    }, async (input, context) => {
      const { flow } = await flows.editable(context, input.flowId);
      const runAsKind: IncomingWebhookRunAsKind = input.runAsKind ?? "owner";
      const callerPolicy = await policyFor(context.workspace, context.actor.kind === "person" ? context.actor.id : undefined, runAsKind);
      if (!callerPolicy.allowed) {
        await recordAudit(context, ops.create.id, "forbidden", { flowId: flow.id, ending: "policy_disabled" });
        throw new WorkspaceError("forbidden", callerPolicy.reason ?? "Incoming webhooks are disabled by policy.");
      }
      const ownerPolicy = await policyFor(context.workspace, flow.owner.id, runAsKind);
      if (!ownerPolicy.allowed) {
        await recordAudit(context, ops.create.id, "forbidden", { flowId: flow.id, ending: "policy_disabled" });
        throw new WorkspaceError("forbidden", ownerPolicy.reason ?? "Incoming webhooks are disabled for this flow owner's department.");
      }
      const runAs = await authorizeRunAs(context, flow, runAsKind, input.runAsId);
      const hmacMode: IncomingWebhookHmacMode = input.hmacMode ?? "standard_webhooks";
      const hmacConfig = normalizeProviderConfig(hmacMode, input.hmacConfig);
      const payloadSchema = validateAndCompileSchema(input.payloadSchema);
      const maxBodyBytes = input.maxBodyBytes ?? DEFAULT_WEBHOOK_MAX_BODY_BYTES;
      if (!Number.isInteger(maxBodyBytes) || maxBodyBytes < MIN_WEBHOOK_MAX_BODY_BYTES || maxBodyBytes > MAX_WEBHOOK_BODY_BYTES) {
        throw new WorkspaceError("invalid_input", `maxBodyBytes must be an integer between ${MIN_WEBHOOK_MAX_BODY_BYTES} and ${MAX_WEBHOOK_BODY_BYTES}.`);
      }
      const rateLimitPerMinute = input.rateLimitPerMinute ?? DEFAULT_WEBHOOK_RATE_LIMIT_PER_MINUTE;
      if (!Number.isInteger(rateLimitPerMinute) || rateLimitPerMinute < MIN_WEBHOOK_RATE_LIMIT_PER_MINUTE || rateLimitPerMinute > MAX_WEBHOOK_RATE_LIMIT_PER_MINUTE) {
        throw new WorkspaceError("invalid_input", `rateLimitPerMinute must be an integer between ${MIN_WEBHOOK_RATE_LIMIT_PER_MINUTE} and ${MAX_WEBHOOK_RATE_LIMIT_PER_MINUTE}.`);
      }

      const token = randomBytes(32).toString("base64url");
      const secret = newSecret();
      const secretRef = await secrets.write(secret);
      const at = now();
      const stored: StoredIncomingWebhook = {
        workspace: context.workspace,
        id: `wh_${randomBytes(8).toString("hex")}`,
        flowId: flow.id,
        token,
        tokenHash: sha256Hex(token),
        secretRef,
        hmacMode,
        hmacConfig,
        payloadSchema,
        maxBodyBytes,
        rateLimitPerMinute,
        runAsKind: runAs.runAsKind,
        runAsId: runAs.runAsId,
        runAsName: runAs.runAsName,
        enabled: input.enabled ?? true,
        createdBy: context.actor.id,
        createdAt: at,
        updatedAt: at,
      };

      try {
        await repository.atomically(async (store) => {
          await store.putIncomingWebhook(stored);
          await events.publish(context, incomingWebhookEvents.created.type, {
            id: stored.id,
            flowId: stored.flowId,
            hmacMode: stored.hmacMode,
            runAsKind: stored.runAsKind,
            runAsId: stored.runAsId,
          }, { subject: stored.id });
        });
      } catch (error) {
        await forget(secretRef);
        throw error;
      }

      const result: IncomingWebhookWithSecret = { ...toView(stored, { allowed: true }), secret };
      return result;
    }, writeAvailability),

    capability<{ id: string }>({
      ...query,
      id: ops.get.id,
      description: ops.get.description,
      input: ops.get.input,
      output: ops.get.output,
      acts: [{ act: "read", resource: "automation.webhook", target: "id" }],
    }, async ({ id }, context) => {
      const webhook = await repository.incomingWebhook(context.workspace, id);
      if (!webhook) throw new WorkspaceError("not_found", `There is no incoming webhook ${id}.`);
      let ownerId: string | undefined;
      try {
        const { flow } = await flows.visible(context, webhook.flowId);
        ownerId = flow.owner.id;
      } catch (error) {
        if (!(await canAdministerFlows(context))) throw error;
        const flow = await repository.documentFlow(context.workspace, webhook.flowId);
        ownerId = flow?.owner.id ?? (webhook.runAsKind === "owner" ? webhook.runAsId : webhook.createdBy);
      }
      const policy = await policyFor(context.workspace, ownerId, webhook.runAsKind);
      return toView(webhook, policy);
    }),

    capability<{ flowId?: string }>({
      ...query,
      id: ops.list.id,
      description: ops.list.description,
      input: ops.list.input,
      output: ops.list.output,
      acts: [{ act: "read", resource: "automation.webhook" }],
    }, async ({ flowId }, context): Promise<IncomingWebhookListView> => {
      const callerPolicy = await policyFor(context.workspace, context.actor.kind === "person" ? context.actor.id : undefined);
      const isAdmin = await canAdministerFlows(context);
      if (flowId) {
        let ownerId: string | undefined;
        try {
          const { flow } = await flows.visible(context, flowId);
          ownerId = flow.owner.id;
        } catch (error) {
          if (!isAdmin) throw error;
          const flow = await repository.documentFlow(context.workspace, flowId);
          if (!flow) throw error;
          ownerId = flow.owner.id;
        }
        const flowPolicy = await policyFor(context.workspace, ownerId);
        const rows = await repository.incomingWebhooks(context.workspace, { flowId });
        const effective = callerPolicy.allowed ? flowPolicy : callerPolicy;
        const webhooks = await Promise.all(rows.map(async (row) => {
          const p = await policyFor(context.workspace, ownerId, row.runAsKind);
          return toView(row, p);
        }));
        return { webhooks, policyAllowed: effective.allowed, ...(effective.reason ? { policyReason: effective.reason } : {}) };
      }
      const rows = await repository.incomingWebhooks(context.workspace);
      const visible: IncomingWebhookView[] = [];
      for (const row of rows) {
        try {
          const { flow } = await flows.visible(context, row.flowId);
          const p = await policyFor(context.workspace, flow.owner.id, row.runAsKind);
          visible.push(toView(row, p));
        } catch {
          if (isAdmin) {
            const flow = await repository.documentFlow(context.workspace, row.flowId);
            const ownerId = flow?.owner.id ?? (row.runAsKind === "owner" ? row.runAsId : row.createdBy);
            const p = await policyFor(context.workspace, ownerId, row.runAsKind);
            visible.push(toView(row, p));
          }
        }
      }
      return { webhooks: visible, policyAllowed: callerPolicy.allowed, ...(callerPolicy.reason ? { policyReason: callerPolicy.reason } : {}) };
    }),

    capability<UpdateWebhookInput>({
      ...command,
      id: ops.update.id,
      idempotent: true,
      description: ops.update.description,
      input: ops.update.input,
      output: ops.update.output,
      acts: [{ act: "edit", resource: "automation.webhook", target: "id" }],
    }, async (input, context) => {
      const current = await repository.incomingWebhook(context.workspace, input.id);
      if (!current) throw new WorkspaceError("not_found", `There is no incoming webhook ${input.id}.`);
      // Administrators can disable any workspace webhook for incident response (even on private flows);
      // other edits require full manage authority and active org/department policy enablement.
      const onlyDisabling = input.enabled === false
        && input.hmacMode === undefined && input.hmacConfig === undefined && input.payloadSchema === undefined
        && input.maxBodyBytes === undefined && input.rateLimitPerMinute === undefined
        && input.runAsKind === undefined && input.runAsId === undefined;
      const flow = await authorizeManage(context, current, onlyDisabling ? "disable" : "edit");

      const nextMode: IncomingWebhookHmacMode = input.hmacMode ?? current.hmacMode;
      const nextConfig = input.hmacMode !== undefined || input.hmacConfig !== undefined
        ? normalizeProviderConfig(nextMode, input.hmacConfig ?? (nextMode === current.hmacMode ? current.hmacConfig as Partial<ProviderHmacConfig> : undefined))
        : current.hmacConfig;
      const nextSchema = input.payloadSchema !== undefined ? validateAndCompileSchema(input.payloadSchema) : current.payloadSchema;
      const nextMaxBody = input.maxBodyBytes ?? current.maxBodyBytes;
      if (!Number.isInteger(nextMaxBody) || nextMaxBody < MIN_WEBHOOK_MAX_BODY_BYTES || nextMaxBody > MAX_WEBHOOK_BODY_BYTES) {
        throw new WorkspaceError("invalid_input", `maxBodyBytes must be an integer between ${MIN_WEBHOOK_MAX_BODY_BYTES} and ${MAX_WEBHOOK_BODY_BYTES}.`);
      }
      const nextRateLimit = input.rateLimitPerMinute ?? current.rateLimitPerMinute;
      if (!Number.isInteger(nextRateLimit) || nextRateLimit < MIN_WEBHOOK_RATE_LIMIT_PER_MINUTE || nextRateLimit > MAX_WEBHOOK_RATE_LIMIT_PER_MINUTE) {
        throw new WorkspaceError("invalid_input", `rateLimitPerMinute must be an integer between ${MIN_WEBHOOK_RATE_LIMIT_PER_MINUTE} and ${MAX_WEBHOOK_RATE_LIMIT_PER_MINUTE}.`);
      }
      const nextRunAs = input.runAsKind !== undefined || input.runAsId !== undefined
        ? await authorizeRunAs(context, flow!, input.runAsKind ?? current.runAsKind, input.runAsId ?? (input.runAsKind === "owner" ? undefined : current.runAsId))
        : { runAsKind: current.runAsKind, runAsId: current.runAsId, runAsName: current.runAsName };

      const ownerPolicyUserId = flow?.owner.id ?? (nextRunAs.runAsKind === "owner" ? nextRunAs.runAsId : current.createdBy);
      if (!onlyDisabling) {
        const callerPolicy = await policyFor(context.workspace, context.actor.kind === "person" ? context.actor.id : undefined, nextRunAs.runAsKind);
        if (!callerPolicy.allowed) {
          await recordAudit(context, ops.update.id, "forbidden", { webhookId: current.id, flowId: current.flowId, ending: "policy_disabled" });
          throw new WorkspaceError("forbidden", callerPolicy.reason ?? "Incoming webhooks are disabled by policy.");
        }
        const ownerPolicy = await policyFor(context.workspace, ownerPolicyUserId, nextRunAs.runAsKind);
        if (!ownerPolicy.allowed) {
          await recordAudit(context, ops.update.id, "forbidden", { webhookId: current.id, flowId: current.flowId, ending: "policy_disabled" });
          throw new WorkspaceError("forbidden", ownerPolicy.reason ?? "Incoming webhooks are disabled for this flow owner's department.");
        }
      }

      const updated: StoredIncomingWebhook = {
        ...current,
        hmacMode: nextMode,
        hmacConfig: nextConfig,
        payloadSchema: nextSchema,
        maxBodyBytes: nextMaxBody,
        rateLimitPerMinute: nextRateLimit,
        runAsKind: nextRunAs.runAsKind,
        runAsId: nextRunAs.runAsId,
        runAsName: nextRunAs.runAsName,
        enabled: input.enabled ?? current.enabled,
        updatedAt: now(),
      };
      const changedFields = Object.keys(input).filter((key) => key !== "id");
      await repository.atomically(async (store) => {
        await store.putIncomingWebhook(updated);
        await events.publish(context, incomingWebhookEvents.updated.type, {
          id: updated.id,
          flowId: updated.flowId,
          fields: changedFields,
        }, { subject: updated.id });
      });
      const policy = await policyFor(context.workspace, ownerPolicyUserId, updated.runAsKind);
      return toView(updated, policy);
    }, writeAvailability),

    capability<{ id: string }>({
      ...command,
      id: ops.rotateSecret.id,
      idempotent: false,
      oneTimeResult: true,
      description: ops.rotateSecret.description,
      input: ops.rotateSecret.input,
      output: ops.rotateSecret.output,
      acts: [{ act: "rotate", resource: "automation.webhook", target: "id" }],
    }, async ({ id }, context) => {
      const current = await repository.incomingWebhook(context.workspace, id);
      if (!current) throw new WorkspaceError("not_found", `There is no incoming webhook ${id}.`);
      const flow = (await authorizeManage(context, current, "edit"))!;
      const newPlainSecret = newSecret();
      const newSecretRef = await secrets.write(newPlainSecret);
      const at = now();
      const oldSecretRef = current.secretRef;
      const oldPrevRef = current.previousSecretRef;
      // Immediately invalidate previous secret (no overlap by default).
      const { previousSecretRef: _prev, previousSecretUntil: _until, ...rest } = current;
      const rotated: StoredIncomingWebhook = {
        ...rest,
        secretRef: newSecretRef,
        rotatedAt: at,
        updatedAt: at,
      };
      try {
        await repository.atomically(async (store) => {
          await store.putIncomingWebhook(rotated);
          await events.publish(context, incomingWebhookEvents.rotated.type, {
            id: rotated.id,
            flowId: rotated.flowId,
            rotatedAt: at,
          }, { subject: rotated.id });
        });
      } catch (error) {
        await forget(newSecretRef);
        throw error;
      }
      await forget(oldSecretRef);
      await forget(oldPrevRef);
      await recordAudit(context, ops.rotateSecret.id, "done", {
        webhookId: rotated.id,
        flowId: rotated.flowId,
        onBehalfOf: rotated.runAsId,
        ending: "rotated_immediate",
      });
      const policy = await policyFor(context.workspace, flow.owner.id, rotated.runAsKind);
      const result: IncomingWebhookWithSecret = { ...toView(rotated, policy), secret: newPlainSecret };
      return result;
    }, writeAvailability),

    capability<{ id: string }>({
      ...command,
      effect: "destructive",
      id: ops.delete.id,
      idempotent: true,
      description: ops.delete.description,
      input: ops.delete.input,
      output: ops.delete.output,
      acts: [{ act: "delete", resource: "automation.webhook", target: "id" }],
    }, async ({ id }, context) => {
      const current = await repository.incomingWebhook(context.workspace, id);
      if (!current) throw new WorkspaceError("not_found", `There is no incoming webhook ${id}.`);
      await authorizeManage(context, current, "delete");
      await repository.atomically(async (store) => {
        await store.removeIncomingWebhook(context.workspace, id);
        await events.publish(context, incomingWebhookEvents.deleted.type, {
          id: current.id,
          flowId: current.flowId,
        }, { subject: current.id });
      });
      await forget(current.secretRef);
      await forget(current.previousSecretRef);
      return { deleted: id };
    }, writeAvailability),
  ];

  return { capabilities, receive, verifyStarter, removeForFlow, policyFor, ipLimiter, webhookLimiter };
}

export type IncomingWebhooks = ReturnType<typeof startIncomingWebhooks>;
