import type { CloudEventsEnvelopeMetadata } from "@open-workspace/core/process-standards";
import { parseTraceparent, sanitizeCorrelationId } from "@open-workspace/core/trace-propagation";

/*
 * Y.8 Native CloudEvents 1.0 HTTP Webhook Intake (`BP80`):
 * Supports BOTH:
 *   1. Structured content mode (`Content-Type: application/cloudevents+json`)
 *   2. Binary content mode (`ce-specversion`, `ce-id`, `ce-source`, `ce-type`, `ce-time`, `ce-subject`, `ce-traceparent` headers + raw body)
 *
 * Security invariants:
 *   - Strictly enforces `specversion === "1.0"`; rejects any other specversion with 400.
 *   - Rejects CR/LF/NUL/control characters, duplicate conflicting `ce-*` headers, malformed percent-encoding,
 *     prototype-pollution keys (`__proto__`, `constructor`, `prototype`), and malformed `traceparent` extensions with 400.
 *   - Preserves exact CloudEvents `id`, `source`, `type`, `time`, `subject`, `datacontenttype`, and W3C `traceparent`
 *     onto the triggered flow run, correlation, and inbound cross-system trace span.
 */

export type CloudEventsHeaderMap = Record<string, string | string[] | undefined>;

export type CloudEventsIntakeResult =
  | { kind: "none" }
  | { kind: "invalid"; reason: string; message: string }
  | {
      kind: "cloudevent";
      metadata: CloudEventsEnvelopeMetadata;
      /** Raw bytes to feed through JSON Schema payload validation (`data` in structured mode, body in binary mode). */
      dataRawBuffer: Buffer;
      /** True when structured mode carried explicit JSON object `data` (enables schema fallback if schema expects envelope). */
      structuredEnvelopeRaw?: Buffer;
    };

const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/;
const RFC3339_RE = /^\d{4}-\d{2}-\d{2}[Tt]\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:[Zz]|[+-]\d{2}:\d{2})$/;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const STANDARD_STRUCTURED_KEYS = new Set([
  "specversion",
  "id",
  "source",
  "type",
  "time",
  "subject",
  "datacontenttype",
  "dataschema",
  "data",
  "data_base64",
  "traceparent",
  "tracestate",
  "correlationid",
]);
const STANDARD_BINARY_HEADERS = new Set([
  "ce-specversion",
  "ce-id",
  "ce-source",
  "ce-type",
  "ce-time",
  "ce-subject",
  "ce-dataschema",
  "ce-traceparent",
  "ce-tracestate",
  "ce-correlationid",
]);

function mediaTypeOf(contentType: string | undefined): string {
  if (!contentType) return "";
  return contentType.split(";")[0]!.trim().toLowerCase();
}

function getHeaderSingle(
  headers: CloudEventsHeaderMap,
  name: string,
): { ok: true; value?: string } | { ok: false; message: string } {
  const lower = name.toLowerCase();
  for (const [k, raw] of Object.entries(headers)) {
    if (k.toLowerCase() !== lower) continue;
    if (raw === undefined) return { ok: true, value: undefined };
    if (Array.isArray(raw)) {
      if (raw.length === 0) return { ok: true, value: undefined };
      if (raw.length > 1) {
        return { ok: false, message: `Duplicate conflicting CloudEvents header "${name}".` };
      }
      return { ok: true, value: raw[0] };
    }
    return { ok: true, value: raw };
  }
  return { ok: true, value: undefined };
}

function validateSafeString(
  field: string,
  value: unknown,
  maxLength: number,
  required: boolean,
): { ok: true; value?: string } | { ok: false; reason: string; message: string } {
  if (value === undefined || value === null) {
    if (required) {
      return {
        ok: false,
        reason: `missing_cloudevents_${field}`,
        message: `CloudEvents 1.0 attribute "${field}" is required.`,
      };
    }
    return { ok: true, value: undefined };
  }
  if (typeof value !== "string") {
    return {
      ok: false,
      reason: `invalid_cloudevents_${field}`,
      message: `CloudEvents 1.0 attribute "${field}" must be a string.`,
    };
  }
  if (CONTROL_CHARS_RE.test(value)) {
    return {
      ok: false,
      reason: "invalid_cloudevents_header",
      message: `CloudEvents 1.0 attribute "${field}" contains forbidden control characters.`,
    };
  }
  const trimmed = value.trim();
  if (required && !trimmed) {
    return {
      ok: false,
      reason: `missing_cloudevents_${field}`,
      message: `CloudEvents 1.0 attribute "${field}" must not be empty.`,
    };
  }
  if (trimmed.length > maxLength) {
    return {
      ok: false,
      reason: `invalid_cloudevents_${field}`,
      message: `CloudEvents 1.0 attribute "${field}" exceeds maximum length of ${maxLength} characters.`,
    };
  }
  return { ok: true, value: trimmed || undefined };
}

function validateRfc3339Time(value: string | undefined): { ok: true; value?: string } | { ok: false; reason: string; message: string } {
  if (value === undefined) return { ok: true, value: undefined };
  if (!RFC3339_RE.test(value) || !Number.isFinite(Date.parse(value))) {
    return {
      ok: false,
      reason: "invalid_cloudevents_time",
      message: `CloudEvents 1.0 "time" attribute must be a valid RFC 3339 timestamp (got "${value.slice(0, 64)}").`,
    };
  }
  return { ok: true, value };
}

function validateTraceparentExtension(
  value: unknown,
): { ok: true; value?: string } | { ok: false; reason: string; message: string } {
  if (value === undefined || value === null) return { ok: true, value: undefined };
  if (typeof value !== "string" || CONTROL_CHARS_RE.test(value)) {
    return {
      ok: false,
      reason: "invalid_cloudevents_traceparent",
      message: "CloudEvents distributed-tracing extension \"traceparent\" must be a valid W3C traceparent string.",
    };
  }
  const parsed = parseTraceparent(value);
  if (!parsed) {
    return {
      ok: false,
      reason: "invalid_cloudevents_traceparent",
      message: `CloudEvents distributed-tracing extension "traceparent" is not a valid W3C traceparent ("${value.slice(0, 80)}").`,
    };
  }
  return { ok: true, value: parsed.raw };
}

function decodeBinaryHeaderValue(
  headerName: string,
  raw: string,
): { ok: true; value: string } | { ok: false; reason: string; message: string } {
  if (CONTROL_CHARS_RE.test(raw)) {
    return {
      ok: false,
      reason: "invalid_cloudevents_header",
      message: `CloudEvents header "${headerName}" contains forbidden control characters.`,
    };
  }
  let decoded = raw;
  if (raw.includes("%")) {
    try {
      decoded = decodeURIComponent(raw);
    } catch {
      return {
        ok: false,
        reason: "invalid_cloudevents_header",
        message: `CloudEvents header "${headerName}" contains malformed percent-encoding.`,
      };
    }
  }
  if (CONTROL_CHARS_RE.test(decoded)) {
    return {
      ok: false,
      reason: "invalid_cloudevents_header",
      message: `CloudEvents header "${headerName}" decodes to forbidden control characters.`,
    };
  }
  return { ok: true, value: decoded };
}

function checkNoForbiddenKeys(value: unknown, depth = 0): string | undefined {
  if (depth > 32) return "CloudEvents payload exceeds maximum nesting depth.";
  if (!value || typeof value !== "object") return undefined;
  if (Array.isArray(value)) {
    for (const item of value) {
      const err = checkNoForbiddenKeys(item, depth + 1);
      if (err) return err;
    }
    return undefined;
  }
  for (const key of Object.getOwnPropertyNames(value)) {
    if (FORBIDDEN_KEYS.has(key)) return `CloudEvents payload contains forbidden property "${key}".`;
    const err = checkNoForbiddenKeys((value as Record<string, unknown>)[key], depth + 1);
    if (err) return err;
  }
  return undefined;
}

/**
 * Detects and validates a CloudEvents 1.0 HTTP request in either structured mode
 * (`Content-Type: application/cloudevents+json`) or binary mode (`ce-*` HTTP headers).
 * Returns `{ kind: "none" }` for ordinary non-CloudEvents webhooks so legacy webhooks are unaffected.
 */
export function parseCloudEventsIntake(
  headers: CloudEventsHeaderMap,
  rawBody: Buffer,
): CloudEventsIntakeResult {
  const ctHeader = getHeaderSingle(headers, "content-type");
  if (!ctHeader.ok) {
    return { kind: "invalid", reason: "invalid_cloudevents_header", message: ctHeader.message };
  }
  const contentType = ctHeader.value;
  if (contentType !== undefined && CONTROL_CHARS_RE.test(contentType)) {
    return {
      kind: "invalid",
      reason: "invalid_cloudevents_header",
      message: "Content-Type header contains forbidden control characters.",
    };
  }
  const mediaType = mediaTypeOf(contentType);
  const ceHeaderKeys = Object.keys(headers).filter((k) => k.toLowerCase().startsWith("ce-"));

  // 1. Structured Content Mode: `Content-Type: application/cloudevents+json`
  if (mediaType === "application/cloudevents+json") {
    const text = rawBody.toString("utf8");
    if (!text.trim()) {
      return {
        kind: "invalid",
        reason: "invalid_cloudevents_body",
        message: "Structured CloudEvents 1.0 payload must be a non-empty JSON object.",
      };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (err) {
      return {
        kind: "invalid",
        reason: "invalid_cloudevents_body",
        message: `Structured CloudEvents 1.0 payload is not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {
        kind: "invalid",
        reason: "invalid_cloudevents_body",
        message: "Structured CloudEvents 1.0 payload must be a JSON object.",
      };
    }
    const keyIssue = checkNoForbiddenKeys(parsed);
    if (keyIssue) {
      return { kind: "invalid", reason: "invalid_cloudevents_body", message: keyIssue };
    }
    const obj = parsed as Record<string, unknown>;
    if (obj.specversion !== "1.0") {
      return {
        kind: "invalid",
        reason: "invalid_cloudevents_specversion",
        message: `Unsupported CloudEvents specversion "${String(obj.specversion ?? "")}". Only CloudEvents "1.0" is supported.`,
      };
    }
    const idCheck = validateSafeString("id", obj.id, 256, true);
    if (!idCheck.ok) return { kind: "invalid", reason: idCheck.reason, message: idCheck.message };
    const sourceCheck = validateSafeString("source", obj.source, 512, true);
    if (!sourceCheck.ok) return { kind: "invalid", reason: sourceCheck.reason, message: sourceCheck.message };
    const typeCheck = validateSafeString("type", obj.type, 256, true);
    if (!typeCheck.ok) return { kind: "invalid", reason: typeCheck.reason, message: typeCheck.message };

    const timeStrCheck = validateSafeString("time", obj.time, 64, false);
    if (!timeStrCheck.ok) return { kind: "invalid", reason: timeStrCheck.reason, message: timeStrCheck.message };
    const timeCheck = validateRfc3339Time(timeStrCheck.value);
    if (!timeCheck.ok) return { kind: "invalid", reason: timeCheck.reason, message: timeCheck.message };

    const subjectCheck = validateSafeString("subject", obj.subject, 512, false);
    if (!subjectCheck.ok) return { kind: "invalid", reason: subjectCheck.reason, message: subjectCheck.message };
    const dctCheck = validateSafeString("datacontenttype", obj.datacontenttype, 256, false);
    if (!dctCheck.ok) return { kind: "invalid", reason: dctCheck.reason, message: dctCheck.message };
    const dsCheck = validateSafeString("dataschema", obj.dataschema, 512, false);
    if (!dsCheck.ok) return { kind: "invalid", reason: dsCheck.reason, message: dsCheck.message };

    const traceCheck = validateTraceparentExtension(obj.traceparent);
    if (!traceCheck.ok) return { kind: "invalid", reason: traceCheck.reason, message: traceCheck.message };
    const tracestateCheck = validateSafeString("tracestate", obj.tracestate, 512, false);
    if (!tracestateCheck.ok) return { kind: "invalid", reason: tracestateCheck.reason, message: tracestateCheck.message };

    let correlationId: string | undefined;
    if (obj.correlationid !== undefined && obj.correlationid !== null) {
      if (typeof obj.correlationid !== "string" || CONTROL_CHARS_RE.test(obj.correlationid)) {
        return {
          kind: "invalid",
          reason: "invalid_cloudevents_correlationid",
          message: "CloudEvents \"correlationid\" extension must be a clean string.",
        };
      }
      correlationId = sanitizeCorrelationId(obj.correlationid);
      if (!correlationId) {
        return {
          kind: "invalid",
          reason: "invalid_cloudevents_correlationid",
          message: "CloudEvents \"correlationid\" extension contains invalid characters.",
        };
      }
    }

    const extensions: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj)) {
      if (!STANDARD_STRUCTURED_KEYS.has(k) && !FORBIDDEN_KEYS.has(k)) {
        extensions[k] = v;
      }
    }

    const dataPayload = obj.data !== undefined
      ? obj.data
      : typeof obj.data_base64 === "string"
        ? { data_base64: obj.data_base64 }
        : {};
    const dataRawBuffer = Buffer.from(JSON.stringify(dataPayload), "utf8");

    const metadata: CloudEventsEnvelopeMetadata = {
      mode: "structured",
      specversion: "1.0",
      id: idCheck.value!,
      source: sourceCheck.value!,
      type: typeCheck.value!,
      ...(timeCheck.value ? { time: timeCheck.value } : {}),
      ...(subjectCheck.value ? { subject: subjectCheck.value } : {}),
      ...(dctCheck.value ? { datacontenttype: dctCheck.value } : {}),
      ...(dsCheck.value ? { dataschema: dsCheck.value } : {}),
      ...(traceCheck.value ? { traceparent: traceCheck.value } : {}),
      ...(tracestateCheck.value ? { tracestate: tracestateCheck.value } : {}),
      ...(correlationId ? { correlationId } : {}),
      ...(Object.keys(extensions).length ? { extensions } : {}),
    };

    return {
      kind: "cloudevent",
      metadata,
      dataRawBuffer,
      structuredEnvelopeRaw: rawBody,
    };
  }

  // 2. Binary Content Mode: presence of any `ce-*` HTTP header
  if (ceHeaderKeys.length > 0) {
    const decodedHeaders = new Map<string, string>();
    for (const key of ceHeaderKeys) {
      const lower = key.toLowerCase();
      if (decodedHeaders.has(lower)) {
        return {
          kind: "invalid",
          reason: "invalid_cloudevents_header",
          message: `Duplicate CloudEvents header "${lower}".`,
        };
      }
      const single = getHeaderSingle(headers, key);
      if (!single.ok) {
        return { kind: "invalid", reason: "invalid_cloudevents_header", message: single.message };
      }
      if (single.value === undefined) continue;
      const dec = decodeBinaryHeaderValue(lower, single.value);
      if (!dec.ok) return { kind: "invalid", reason: dec.reason, message: dec.message };
      decodedHeaders.set(lower, dec.value);
    }

    const specversion = decodedHeaders.get("ce-specversion")?.trim();
    if (specversion !== "1.0") {
      return {
        kind: "invalid",
        reason: "invalid_cloudevents_specversion",
        message: `Unsupported CloudEvents ce-specversion "${specversion ?? ""}". Only CloudEvents "1.0" is supported.`,
      };
    }

    const idCheck = validateSafeString("id", decodedHeaders.get("ce-id"), 256, true);
    if (!idCheck.ok) return { kind: "invalid", reason: idCheck.reason, message: idCheck.message };
    const sourceCheck = validateSafeString("source", decodedHeaders.get("ce-source"), 512, true);
    if (!sourceCheck.ok) return { kind: "invalid", reason: sourceCheck.reason, message: sourceCheck.message };
    const typeCheck = validateSafeString("type", decodedHeaders.get("ce-type"), 256, true);
    if (!typeCheck.ok) return { kind: "invalid", reason: typeCheck.reason, message: typeCheck.message };

    const timeStrCheck = validateSafeString("time", decodedHeaders.get("ce-time"), 64, false);
    if (!timeStrCheck.ok) return { kind: "invalid", reason: timeStrCheck.reason, message: timeStrCheck.message };
    const timeCheck = validateRfc3339Time(timeStrCheck.value);
    if (!timeCheck.ok) return { kind: "invalid", reason: timeCheck.reason, message: timeCheck.message };

    const subjectCheck = validateSafeString("subject", decodedHeaders.get("ce-subject"), 512, false);
    if (!subjectCheck.ok) return { kind: "invalid", reason: subjectCheck.reason, message: subjectCheck.message };
    const dsCheck = validateSafeString("dataschema", decodedHeaders.get("ce-dataschema"), 512, false);
    if (!dsCheck.ok) return { kind: "invalid", reason: dsCheck.reason, message: dsCheck.message };

    const traceCheck = validateTraceparentExtension(decodedHeaders.get("ce-traceparent"));
    if (!traceCheck.ok) return { kind: "invalid", reason: traceCheck.reason, message: traceCheck.message };
    const tracestateCheck = validateSafeString("tracestate", decodedHeaders.get("ce-tracestate"), 512, false);
    if (!tracestateCheck.ok) return { kind: "invalid", reason: tracestateCheck.reason, message: tracestateCheck.message };

    let correlationId: string | undefined;
    const rawCorr = decodedHeaders.get("ce-correlationid");
    if (rawCorr !== undefined) {
      correlationId = sanitizeCorrelationId(rawCorr);
      if (!correlationId) {
        return {
          kind: "invalid",
          reason: "invalid_cloudevents_correlationid",
          message: "CloudEvents header \"ce-correlationid\" contains invalid characters.",
        };
      }
    }

    const extensions: Record<string, unknown> = {};
    for (const [k, v] of decodedHeaders.entries()) {
      if (STANDARD_BINARY_HEADERS.has(k)) continue;
      const extName = k.slice(3);
      if (!extName || FORBIDDEN_KEYS.has(extName)) continue;
      extensions[extName] = v;
    }

    const dctCheck = validateSafeString("datacontenttype", contentType, 256, false);
    if (!dctCheck.ok) return { kind: "invalid", reason: dctCheck.reason, message: dctCheck.message };

    let dataRawBuffer: Buffer;
    if (rawBody.length === 0) {
      dataRawBuffer = Buffer.from("{}", "utf8");
    } else if (!mediaType || mediaType === "application/json" || mediaType.endsWith("+json")) {
      dataRawBuffer = rawBody;
    } else if (mediaType.startsWith("text/")) {
      dataRawBuffer = Buffer.from(JSON.stringify({ data: rawBody.toString("utf8") }), "utf8");
    } else {
      dataRawBuffer = Buffer.from(JSON.stringify({ data_base64: rawBody.toString("base64") }), "utf8");
    }

    const metadata: CloudEventsEnvelopeMetadata = {
      mode: "binary",
      specversion: "1.0",
      id: idCheck.value!,
      source: sourceCheck.value!,
      type: typeCheck.value!,
      ...(timeCheck.value ? { time: timeCheck.value } : {}),
      ...(subjectCheck.value ? { subject: subjectCheck.value } : {}),
      ...(dctCheck.value ? { datacontenttype: dctCheck.value } : {}),
      ...(dsCheck.value ? { dataschema: dsCheck.value } : {}),
      ...(traceCheck.value ? { traceparent: traceCheck.value } : {}),
      ...(tracestateCheck.value ? { tracestate: tracestateCheck.value } : {}),
      ...(correlationId ? { correlationId } : {}),
      ...(Object.keys(extensions).length ? { extensions } : {}),
    };

    return {
      kind: "cloudevent",
      metadata,
      dataRawBuffer,
    };
  }

  return { kind: "none" };
}

/** Attaches preserved CloudEvents 1.0 metadata to the validated webhook payload for `$workflow.input`. */
export function attachCloudEventsToFlowInput(
  payload: unknown,
  metadata: CloudEventsEnvelopeMetadata,
): Record<string, unknown> {
  if (payload && typeof payload === "object" && !Array.isArray(payload)) {
    return {
      ...(payload as Record<string, unknown>),
      cloudevents: metadata,
    };
  }
  return {
    data: payload,
    cloudevents: metadata,
  };
}
