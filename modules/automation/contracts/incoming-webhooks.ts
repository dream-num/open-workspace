import type { CapabilityDefinition, JsonSchema } from "@open-workspace/core/capability";
import type { EventDefinition } from "@open-workspace/core/event";

/*
 * BP52 Step C — Incoming-Webhook Flow Starter (2026-12-06 supplement section C.5, Issue #1201):
 * Gives a flow a unique unauthenticated HTTPS/HTTP endpoint (`POST /workspace-api/automation/incoming/<token>`)
 * that third-party systems without Open Workspace sign-in can POST to, verified by HMAC signatures
 * (Standard Webhooks by default, or configurable provider HMAC), replay protection, JSON Schema validation,
 * streaming body size limit, per-webhook & per-IP rate limits, strict execution identity (flow owner or
 * explicitly authorized service account — never the caller), and org/department policy enablement.
 */

/** Public unauthenticated endpoint prefix for incoming webhook triggers. */
export const INCOMING_WEBHOOK_ROUTE = "/workspace-api/automation/incoming";

/** Key under `document.metadata` identifying a flow with an incoming-webhook starter. */
export const INCOMING_WEBHOOK_STARTER_KEY = "incomingWebhook";

/** Organization and per-department configuration key controlling incoming webhooks. */
export const INCOMING_WEBHOOKS_ENABLED_SETTING = "automation.incomingWebhooks.enabled";

export const DEFAULT_WEBHOOK_MAX_BODY_BYTES = 262_144; // 256 KiB
export const MIN_WEBHOOK_MAX_BODY_BYTES = 256;
export const MAX_WEBHOOK_BODY_BYTES = 1_048_576; // 1 MiB hard platform cap

export const DEFAULT_WEBHOOK_RATE_LIMIT_PER_MINUTE = 60;
export const MIN_WEBHOOK_RATE_LIMIT_PER_MINUTE = 1;
export const MAX_WEBHOOK_RATE_LIMIT_PER_MINUTE = 600;
export const DEFAULT_WEBHOOK_IP_RATE_LIMIT_PER_MINUTE = 120;

export const DEFAULT_TIMESTAMP_TOLERANCE_SECONDS = 300; // ±5 minutes
export const MAX_TIMESTAMP_TOLERANCE_SECONDS = 3600;
export const REPLAY_TTL_MS = 15 * 60 * 1000; // 15 minutes (> 2× tolerance window)

export const MAX_PAYLOAD_SCHEMA_BYTES = 65_536;
export const MAX_PAYLOAD_SCHEMA_DEPTH = 10;
export const MAX_PAYLOAD_DATA_DEPTH = 16;
export const MAX_PAYLOAD_PROPERTIES = 200;

export const incomingWebhookHmacModes = ["standard_webhooks", "provider_hmac"] as const;
export type IncomingWebhookHmacMode = (typeof incomingWebhookHmacModes)[number];

export const incomingWebhookEncodings = ["hex", "base64"] as const;
export type IncomingWebhookEncoding = (typeof incomingWebhookEncodings)[number];

export const incomingWebhookRunAsKinds = ["owner", "service_account"] as const;
export type IncomingWebhookRunAsKind = (typeof incomingWebhookRunAsKinds)[number];

export const providerTimestampFormats = ["raw", "timestamp.raw"] as const;
export type ProviderTimestampFormat = (typeof providerTimestampFormats)[number];

/** Configuration for third-party provider HMAC verification (e.g., GitHub X-Hub-Signature-256). */
export interface ProviderHmacConfig {
  /** HTTP header carrying the HMAC digest (matched case-insensitively), e.g. "X-Hub-Signature-256". */
  signatureHeader: string;
  /** Optional prefix stripped before comparing the digest, e.g. "sha256=". */
  signaturePrefix?: string;
  /** Digest encoding: "hex" (default) or "base64". */
  encoding?: IncomingWebhookEncoding;
  /** Optional HTTP header carrying a request timestamp (Unix seconds or ISO-8601) for freshness checks. */
  timestampHeader?: string;
  /** What is signed when `timestampHeader` is set: "timestamp.raw" (default, `${timestamp}.${rawBody}`) or "raw" (raw body only). */
  timestampPayloadFormat?: ProviderTimestampFormat;
  /** Freshness window in seconds when `timestampHeader` is set (default 300, max 3600). */
  toleranceSeconds?: number;
  /** Optional HTTP header carrying a unique delivery id for replay deduplication. */
  replayIdHeader?: string;
}

/** Flow document metadata kept at `document.metadata.incomingWebhook` (never contains secrets or URL tokens). */
export interface FlowIncomingWebhookMeta {
  enabled: true;
  webhookId?: string;
}

/** Whether a flow definition declares an incoming-webhook starter. */
export function startsOnIncomingWebhook(definition: { document?: { metadata?: Record<string, unknown> } } | undefined): boolean {
  const meta = definition?.document?.metadata?.[INCOMING_WEBHOOK_STARTER_KEY];
  return Boolean(meta && typeof meta === "object" && (meta as { enabled?: unknown }).enabled === true);
}

/** Reads the incoming-webhook starter metadata from a flow definition, if present. */
export function incomingWebhookMetaOf(definition: { document?: { metadata?: Record<string, unknown> } } | undefined): FlowIncomingWebhookMeta | undefined {
  if (!startsOnIncomingWebhook(definition)) return undefined;
  const raw = definition!.document!.metadata![INCOMING_WEBHOOK_STARTER_KEY] as { webhookId?: unknown };
  return {
    enabled: true,
    ...(typeof raw.webhookId === "string" && raw.webhookId.trim() ? { webhookId: raw.webhookId.trim() } : {}),
  };
}

/** Safe view of an incoming webhook endpoint returned by `get`, `list` and `update`. Never includes the plaintext secret. */
export interface IncomingWebhookView {
  id: string;
  flowId: string;
  url: string;
  hmacMode: IncomingWebhookHmacMode;
  hmacConfig: ProviderHmacConfig | Record<string, never>;
  payloadSchema: JsonSchema;
  maxBodyBytes: number;
  rateLimitPerMinute: number;
  runAsKind: IncomingWebhookRunAsKind;
  runAsId: string;
  runAsName: string;
  enabled: boolean;
  secretConfigured: boolean;
  createdBy: string;
  createdAt: number;
  updatedAt: number;
  rotatedAt?: number;
  lastTriggeredAt?: number;
  policyAllowed?: boolean;
  policyReason?: string;
}

/** Returned ONCE by `automation.webhook.create` and `automation.webhook.rotatesecret`. */
export interface IncomingWebhookWithSecret extends IncomingWebhookView {
  secret: string;
}

export interface IncomingWebhookListView {
  webhooks: IncomingWebhookView[];
  policyAllowed: boolean;
  policyReason?: string;
}

export interface IncomingWebhookValidationIssue {
  path: string;
  keyword: string;
  message: string;
}

const id = { type: "string", minLength: 1 };
const text = { type: "string" };
const time = { type: "number" };
const headerName = { type: "string", minLength: 1, maxLength: 128, pattern: "^[A-Za-z0-9-]+$" };

export const providerHmacConfigSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    signatureHeader: { ...headerName, description: "HTTP header carrying the HMAC signature, e.g. X-Hub-Signature-256." },
    signaturePrefix: { type: "string", maxLength: 64, description: "Optional prefix before the digest, e.g. sha256=." },
    encoding: { enum: [...incomingWebhookEncodings], description: "Digest encoding: hex (default) or base64." },
    timestampHeader: { ...headerName, description: "Optional HTTP header carrying a timestamp for freshness verification." },
    timestampPayloadFormat: { enum: [...providerTimestampFormats], description: "Signed payload layout when timestampHeader is set: timestamp.raw (default) or raw." },
    toleranceSeconds: { type: "integer", minimum: 1, maximum: MAX_TIMESTAMP_TOLERANCE_SECONDS, description: "Allowed clock skew in seconds when timestampHeader is set (default 300)." },
    replayIdHeader: { ...headerName, description: "Optional HTTP header carrying a unique delivery identifier for replay rejection." },
  },
};

export const incomingWebhookViewSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "id", "flowId", "url", "hmacMode", "hmacConfig", "payloadSchema", "maxBodyBytes", "rateLimitPerMinute",
    "runAsKind", "runAsId", "runAsName", "enabled", "secretConfigured", "createdBy", "createdAt", "updatedAt",
  ],
  properties: {
    id,
    flowId: id,
    url: { ...text, description: "Unique unauthenticated endpoint URL third-party systems POST signed payloads to." },
    hmacMode: { enum: [...incomingWebhookHmacModes], description: "HMAC verification mode: standard_webhooks (default) or provider_hmac." },
    hmacConfig: { type: "object", description: "Provider HMAC header, prefix, encoding and optional timestamp settings." },
    payloadSchema: { type: "object", description: "JSON Schema validated against every incoming webhook JSON payload." },
    maxBodyBytes: { type: "integer", minimum: MIN_WEBHOOK_MAX_BODY_BYTES, maximum: MAX_WEBHOOK_BODY_BYTES },
    rateLimitPerMinute: { type: "integer", minimum: MIN_WEBHOOK_RATE_LIMIT_PER_MINUTE, maximum: MAX_WEBHOOK_RATE_LIMIT_PER_MINUTE },
    runAsKind: { enum: [...incomingWebhookRunAsKinds], description: "Execution identity kind: flow owner or explicitly bound service account." },
    runAsId: id,
    runAsName: text,
    enabled: { type: "boolean" },
    secretConfigured: { type: "boolean", description: "Whether a sealed signing secret is stored. The plaintext secret is never returned on reads." },
    createdBy: id,
    createdAt: time,
    updatedAt: time,
    rotatedAt: time,
    lastTriggeredAt: time,
    policyAllowed: { type: "boolean", description: "Whether organization and department policy currently permits incoming webhooks." },
    policyReason: { ...text, description: "Reason when organization or department policy blocks incoming webhooks." },
  },
};

export const incomingWebhookWithSecretSchema: JsonSchema = {
  ...incomingWebhookViewSchema,
  required: [...(incomingWebhookViewSchema.required as string[]), "secret"],
  properties: {
    ...(incomingWebhookViewSchema.properties as Record<string, JsonSchema>),
    secret: { ...text, minLength: 1, description: "Plaintext HMAC signing secret returned ONCE on creation or rotation and never shown again." },
  },
};

export const incomingWebhookOperations = {
  create: {
    id: "automation.webhook.create",
    description: "Creates a unique unauthenticated incoming-webhook endpoint bound to an editable flow, seals a newly generated signing secret, and returns the plaintext secret ONCE (never returned again). Enforces organization and department policy and binds execution strictly to the flow owner or an administrator-selected active service account.",
    input: {
      type: "object",
      additionalProperties: false,
      required: ["flowId"],
      properties: {
        flowId: { ...id, description: "The flow id that this incoming webhook triggers." },
        hmacMode: { enum: [...incomingWebhookHmacModes], description: "HMAC signature scheme: standard_webhooks (default) or provider_hmac." },
        hmacConfig: { ...providerHmacConfigSchema, description: "Required when hmacMode is provider_hmac: signature header, optional prefix, encoding, timestampHeader and replayIdHeader." },
        payloadSchema: { type: "object", description: "JSON Schema the incoming JSON payload must match before starting a run (defaults to {\"type\":\"object\"})." },
        maxBodyBytes: { type: "integer", minimum: MIN_WEBHOOK_MAX_BODY_BYTES, maximum: MAX_WEBHOOK_BODY_BYTES, description: `Maximum request body size in bytes (default ${DEFAULT_WEBHOOK_MAX_BODY_BYTES}, max ${MAX_WEBHOOK_BODY_BYTES}).` },
        rateLimitPerMinute: { type: "integer", minimum: MIN_WEBHOOK_RATE_LIMIT_PER_MINUTE, maximum: MAX_WEBHOOK_RATE_LIMIT_PER_MINUTE, description: `Maximum requests accepted per minute for this webhook (default ${DEFAULT_WEBHOOK_RATE_LIMIT_PER_MINUTE}, max ${MAX_WEBHOOK_RATE_LIMIT_PER_MINUTE}).` },
        runAsKind: { enum: [...incomingWebhookRunAsKinds], description: "Execution identity: owner (default, must be the flow owner) or service_account (organization administrators only)." },
        runAsId: { ...id, description: "Required when runAsKind is service_account: active service account id in this organization. Never accepts another human user." },
        enabled: { type: "boolean", description: "Whether the webhook accepts deliveries immediately (default true)." },
      },
    },
    output: incomingWebhookWithSecretSchema,
  },
  get: {
    id: "automation.webhook.get",
    description: "Reads one incoming-webhook endpoint by id (without ever returning its signing secret), including its unique URL, HMAC configuration, payload JSON Schema, limits, execution identity and current organization/department policy state.",
    input: {
      type: "object",
      additionalProperties: false,
      required: ["id"],
      properties: {
        id: { ...id, description: "The incoming webhook id." },
      },
    },
    output: incomingWebhookViewSchema,
  },
  list: {
    id: "automation.webhook.list",
    description: "Lists incoming-webhook endpoints visible to the caller, optionally filtered by flowId, without ever returning signing secrets, together with whether organization and department policy allows incoming webhooks.",
    input: {
      type: "object",
      additionalProperties: false,
      properties: {
        flowId: { ...id, description: "Optional flow id to list only webhooks bound to that flow." },
      },
    },
    output: {
      type: "object",
      additionalProperties: false,
      required: ["webhooks", "policyAllowed"],
      properties: {
        webhooks: { type: "array", items: incomingWebhookViewSchema },
        policyAllowed: { type: "boolean" },
        policyReason: text,
      },
    },
  },
  update: {
    id: "automation.webhook.update",
    description: "Updates an incoming-webhook endpoint's HMAC mode or provider header settings, payload JSON Schema, body size limit, rate limit, execution identity (within the caller's authority) or enabled state. Never returns the signing secret.",
    input: {
      type: "object",
      additionalProperties: false,
      required: ["id"],
      properties: {
        id: { ...id, description: "The incoming webhook id to update." },
        hmacMode: { enum: [...incomingWebhookHmacModes], description: "HMAC signature scheme: standard_webhooks or provider_hmac." },
        hmacConfig: { ...providerHmacConfigSchema, description: "Provider HMAC configuration when hmacMode is provider_hmac." },
        payloadSchema: { type: "object", description: "Updated JSON Schema for validating incoming JSON payloads." },
        maxBodyBytes: { type: "integer", minimum: MIN_WEBHOOK_MAX_BODY_BYTES, maximum: MAX_WEBHOOK_BODY_BYTES },
        rateLimitPerMinute: { type: "integer", minimum: MIN_WEBHOOK_RATE_LIMIT_PER_MINUTE, maximum: MAX_WEBHOOK_RATE_LIMIT_PER_MINUTE },
        runAsKind: { enum: [...incomingWebhookRunAsKinds] },
        runAsId: { ...id, description: "Active service account id when runAsKind is service_account." },
        enabled: { type: "boolean" },
      },
    },
    output: incomingWebhookViewSchema,
  },
  rotateSecret: {
    id: "automation.webhook.rotatesecret",
    description: "Rotates an incoming-webhook endpoint's signing secret, immediately invalidating and forgetting the previous secret by default, auditing the rotation, and returning the new plaintext secret ONCE.",
    input: {
      type: "object",
      additionalProperties: false,
      required: ["id"],
      properties: {
        id: { ...id, description: "The incoming webhook id whose signing secret will be rotated." },
      },
    },
    output: incomingWebhookWithSecretSchema,
  },
  delete: {
    id: "automation.webhook.delete",
    description: "Deletes an incoming-webhook endpoint, forgets its sealed signing secret, clears its replay records, and stops any further HTTP deliveries to its URL.",
    input: {
      type: "object",
      additionalProperties: false,
      required: ["id"],
      properties: {
        id: { ...id, description: "The incoming webhook id to delete." },
      },
    },
    output: {
      type: "object",
      additionalProperties: false,
      required: ["deleted"],
      properties: { deleted: id },
    },
  },
} as const satisfies Record<string, Pick<CapabilityDefinition, "id" | "description" | "input" | "output">>;

export const incomingWebhookEvents = {
  created: {
    type: "automation.webhook.created",
    version: 1,
    resource: "automation.webhook",
    description: "An incoming-webhook endpoint was created for a flow. Carries only identifiers and execution mode, never the signing secret or URL token.",
    data: {
      type: "object",
      required: ["id", "flowId", "hmacMode", "runAsKind", "runAsId"],
      properties: {
        id,
        flowId: id,
        hmacMode: { enum: [...incomingWebhookHmacModes] },
        runAsKind: { enum: [...incomingWebhookRunAsKinds] },
        runAsId: id,
      },
    },
  },
  updated: {
    type: "automation.webhook.updated",
    version: 1,
    resource: "automation.webhook",
    description: "An incoming-webhook endpoint's configuration or enabled state was updated.",
    data: {
      type: "object",
      required: ["id", "flowId", "fields"],
      properties: {
        id,
        flowId: id,
        fields: { type: "array", items: text },
      },
    },
  },
  rotated: {
    type: "automation.webhook.rotated",
    version: 1,
    resource: "automation.webhook",
    description: "An incoming-webhook endpoint's signing secret was rotated and the previous secret was invalidated.",
    data: {
      type: "object",
      required: ["id", "flowId", "rotatedAt"],
      properties: {
        id,
        flowId: id,
        rotatedAt: time,
      },
    },
  },
  deleted: {
    type: "automation.webhook.deleted",
    version: 1,
    resource: "automation.webhook",
    description: "An incoming-webhook endpoint was deleted and its sealed signing secret was forgotten.",
    data: {
      type: "object",
      required: ["id", "flowId"],
      properties: {
        id,
        flowId: id,
      },
    },
  },
  triggered: {
    type: "automation.webhook.triggered",
    version: 1,
    resource: "automation.webhook",
    description: "A verified incoming-webhook delivery passed signature, replay, limit and schema checks and queued a flow run. Carries identifiers only, never payload contents or secrets.",
    data: {
      type: "object",
      required: ["webhookId", "flowId", "runId", "deliveryId"],
      properties: {
        webhookId: id,
        flowId: id,
        runId: id,
        deliveryId: id,
      },
    },
  },
  rejected: {
    type: "automation.webhook.rejected",
    version: 1,
    resource: "automation.webhook",
    description: "An incoming-webhook delivery was rejected before starting a flow run, naming the reason (policy, signature, replay, schema, size or rate limit).",
    data: {
      type: "object",
      required: ["webhookId", "flowId", "reason", "status"],
      properties: {
        webhookId: id,
        flowId: id,
        reason: text,
        status: { type: "integer" },
      },
    },
  },
} as const satisfies Record<string, EventDefinition>;

/** Forbidden object keys that could trigger prototype pollution in parsed schemas or payloads. */
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/** JSON Schema keywords disallowed in user-defined webhook payload schemas to prevent cross-tenant Ajv $id collisions, remote/recursive refs, and regex-key DoS. */
const FORBIDDEN_SCHEMA_KEYWORDS = new Set([
  "$ref", "$dynamicRef", "$recursiveRef",
  "$id", "id", "$anchor", "$dynamicAnchor", "$schema",
  "$defs", "definitions", "patternProperties",
]);

/** Schema keywords whose values are literal data (not subschemas) so nested data keys are not mistaken for schema keywords. */
const DATA_ONLY_KEYWORDS = new Set(["enum", "const", "default", "examples"]);

/** Schema keywords whose direct object values are maps of property names -> subschemas. */
const SUBSCHEMA_MAP_KEYWORDS = new Set(["properties", "dependentSchemas"]);

const MAX_REGEX_QUANTIFIER_BOUND = 100;
const MAX_REGEX_UNBOUNDED_QUANTIFIERS = 4;

/**
 * Stack-based static check rejecting ReDoS-prone regular expression constructs in user-supplied schema patterns:
 * numeric and named backreferences (`\1`–`\9`, `\k<name>`), lookarounds, quantified groups containing nested
 * quantifiers or alternation at any depth, excessive `{m,n}` bounds (> 100), stacked quantifiers, adjacent
 * unbounded quantifiers (even across optional atoms such as `a+b?a+` or `\w+\w+`), multiple unbounded wildcards
 * (`.` or negated classes `[^...]`), and more than 4 unbounded quantifiers per pattern.
 */
export function isSafeRegexPattern(pattern: string): boolean {
  if (pattern.length > 256) return false;
  try {
    new RegExp(pattern);
  } catch {
    return false;
  }

  interface GroupFrame {
    hasQuantifier: boolean;
    hasAlternation: boolean;
    afterUnbounded: boolean;
    parentPrevUnbounded: boolean;
  }
  const stack: GroupFrame[] = [{ hasQuantifier: false, hasAlternation: false, afterUnbounded: false, parentPrevUnbounded: false }];
  let inClass = false;
  let currentClassNegated = false;
  let lastAtomWasGroup: GroupFrame | undefined;
  let lastAtomWasWildcard = false;
  let lastWasQuantifier = false;
  let pendingPrevUnbounded = false;
  let unboundedWildcards = 0;
  let totalUnboundedQuantifiers = 0;

  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    const current = stack[stack.length - 1];

    // Escaped character, anchor (\b/\B), or backreference (\1-\9, \k<name>).
    if (ch === "\\") {
      const next = pattern[i + 1];
      if (next === undefined) return false;
      if (!inClass && ((next >= "1" && next <= "9") || next === "k")) return false; // numeric or named backreference
      if (!inClass) {
        if (next === "b" || next === "B") {
          // Zero-width word-boundary anchor preserves afterUnbounded.
          lastAtomWasGroup = undefined;
          lastAtomWasWildcard = false;
          lastWasQuantifier = false;
        } else {
          pendingPrevUnbounded = current.afterUnbounded;
          current.afterUnbounded = false;
          lastAtomWasGroup = undefined;
          lastAtomWasWildcard = false;
          lastWasQuantifier = false;
        }
      }
      i += 1;
      continue;
    }

    if (inClass) {
      if (ch === "]") {
        inClass = false;
        pendingPrevUnbounded = current.afterUnbounded;
        current.afterUnbounded = false;
        lastAtomWasGroup = undefined;
        lastAtomWasWildcard = currentClassNegated;
        currentClassNegated = false;
        lastWasQuantifier = false;
      }
      continue;
    }

    if (ch === "[") {
      inClass = true;
      currentClassNegated = pattern[i + 1] === "^";
      lastAtomWasGroup = undefined;
      lastAtomWasWildcard = false;
      lastWasQuantifier = false;
      continue;
    }

    if (ch === "^" || ch === "$") {
      // Zero-width line anchors preserve afterUnbounded.
      lastAtomWasGroup = undefined;
      lastAtomWasWildcard = false;
      lastWasQuantifier = false;
      continue;
    }

    if (ch === "(") {
      // Reject lookarounds (?=, (?!, (?<=, (?<!; consume non-capturing / named group headers cleanly.
      if (pattern[i + 1] === "?") {
        const after = pattern[i + 2];
        if (after === "=" || after === "!") return false;
        if (after === "<" && (pattern[i + 3] === "=" || pattern[i + 3] === "!")) return false;
        if (after === ":") {
          i += 2;
        } else if (after === "<") {
          const closeAngle = pattern.indexOf(">", i + 3);
          if (closeAngle === -1) return false;
          i = closeAngle;
        } else {
          const closeFlag = pattern.indexOf(":", i + 2);
          if (closeFlag === -1) return false;
          i = closeFlag;
        }
      }
      stack.push({
        hasQuantifier: false,
        hasAlternation: false,
        afterUnbounded: false,
        parentPrevUnbounded: current.afterUnbounded,
      });
      lastAtomWasGroup = undefined;
      lastAtomWasWildcard = false;
      lastWasQuantifier = false;
      continue;
    }

    if (ch === ")") {
      if (stack.length <= 1) return false;
      const closed = stack.pop()!;
      const parent = stack[stack.length - 1];
      if (closed.hasQuantifier) parent.hasQuantifier = true;
      if (closed.hasAlternation) parent.hasAlternation = true;
      pendingPrevUnbounded = closed.parentPrevUnbounded;
      parent.afterUnbounded = closed.afterUnbounded;
      lastAtomWasGroup = closed;
      lastAtomWasWildcard = false;
      lastWasQuantifier = false;
      continue;
    }

    if (ch === "|") {
      current.hasAlternation = true;
      current.afterUnbounded = false;
      pendingPrevUnbounded = false;
      lastAtomWasGroup = undefined;
      lastAtomWasWildcard = false;
      lastWasQuantifier = false;
      continue;
    }

    // Quantifiers: +, *, ?, {m,n}
    if (ch === "+" || ch === "*" || ch === "?" || ch === "{") {
      // Allow lazy modifier `?` directly after a quantifier (e.g. `+?`), reject other stacked quantifiers.
      if (lastWasQuantifier) {
        if (ch === "?") {
          lastWasQuantifier = false;
          continue;
        }
        return false;
      }

      let isUnbounded = ch === "+" || ch === "*";
      let isOptional = ch === "?" || ch === "*";
      if (ch === "{") {
        const match = /^\{(\d+)(?:,(\d*))?\}/.exec(pattern.slice(i));
        if (!match) {
          // Literal `{` in regex
          pendingPrevUnbounded = current.afterUnbounded;
          current.afterUnbounded = false;
          lastAtomWasGroup = undefined;
          lastAtomWasWildcard = false;
          lastWasQuantifier = false;
          continue;
        }
        const min = Number(match[1]);
        const max = match[2] === undefined ? min : match[2] === "" ? Infinity : Number(match[2]);
        if (min > MAX_REGEX_QUANTIFIER_BOUND || (Number.isFinite(max) && max > MAX_REGEX_QUANTIFIER_BOUND)) {
          return false;
        }
        isUnbounded = !Number.isFinite(max);
        isOptional = min === 0;
        i += match[0].length - 1;
      }

      if (lastAtomWasGroup && (lastAtomWasGroup.hasQuantifier || lastAtomWasGroup.hasAlternation)) {
        return false;
      }

      if (isUnbounded) {
        if (pendingPrevUnbounded) return false; // adjacent unbounded quantifiers (even across optional atoms)
        totalUnboundedQuantifiers += 1;
        if (totalUnboundedQuantifiers > MAX_REGEX_UNBOUNDED_QUANTIFIERS) return false;
        if (lastAtomWasWildcard) {
          unboundedWildcards += 1;
          if (unboundedWildcards > 1) return false;
        }
        current.afterUnbounded = true;
      } else if (isOptional) {
        current.afterUnbounded = pendingPrevUnbounded;
      } else {
        current.afterUnbounded = false;
      }

      current.hasQuantifier = true;
      lastAtomWasGroup = undefined;
      lastAtomWasWildcard = false;
      lastWasQuantifier = true;
      continue;
    }

    pendingPrevUnbounded = current.afterUnbounded;
    current.afterUnbounded = false;
    lastAtomWasGroup = undefined;
    lastAtomWasWildcard = ch === ".";
    lastWasQuantifier = false;
  }

  return !inClass && stack.length === 1;
}

/**
 * Validates that a user-declared JSON Schema for incoming webhook payloads is well-formed and bounded
 * against complexity, cross-tenant `$id` collisions, remote `$ref`, deep nesting, and ReDoS attacks.
 * Returns an error message or `undefined`.
 */
export function payloadSchemaProblem(schema: unknown): string | undefined {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) {
    return "The payload schema must be a JSON Schema object.";
  }
  let serialized: string;
  try {
    serialized = JSON.stringify(schema);
  } catch {
    return "The payload schema must be JSON-serializable.";
  }
  if (new TextEncoder().encode(serialized).length > MAX_PAYLOAD_SCHEMA_BYTES) {
    return `The payload schema exceeds the ${MAX_PAYLOAD_SCHEMA_BYTES}-byte limit.`;
  }
  let propertyCount = 0;
  const visit = (node: unknown, depth: number, path: string, mode: "schema" | "map" | "data"): string | undefined => {
    if (depth > MAX_PAYLOAD_SCHEMA_DEPTH) {
      return `The payload schema exceeds the maximum nesting depth of ${MAX_PAYLOAD_SCHEMA_DEPTH} at ${path}.`;
    }
    if (!node || typeof node !== "object") return undefined;
    if (Array.isArray(node)) {
      if (node.length > MAX_PAYLOAD_PROPERTIES) {
        return `The payload schema array at ${path} exceeds ${MAX_PAYLOAD_PROPERTIES} items.`;
      }
      for (let i = 0; i < node.length; i++) {
        const problem = visit(node[i], depth + 1, `${path}/${i}`, mode === "data" ? "data" : "schema");
        if (problem) return problem;
      }
      return undefined;
    }
    const obj = node as Record<string, unknown>;
    for (const key of Object.getOwnPropertyNames(obj)) {
      if (FORBIDDEN_KEYS.has(key)) {
        return `The payload schema contains a forbidden key (${key}) at ${path}.`;
      }
      if (mode === "schema") {
        if (FORBIDDEN_SCHEMA_KEYWORDS.has(key)) {
          return `Disallowed JSON Schema keyword (${key}) is not permitted in webhook payload schemas at ${path}.`;
        }
        if (key === "pattern") {
          if (typeof obj[key] !== "string" || !isSafeRegexPattern(obj[key] as string)) {
            return `Invalid or unsafe regular expression pattern at ${path}/pattern.`;
          }
        }
        if (key === "properties" && obj[key] && typeof obj[key] === "object" && !Array.isArray(obj[key])) {
          const keys = Object.getOwnPropertyNames(obj[key]);
          propertyCount += keys.length;
          if (propertyCount > MAX_PAYLOAD_PROPERTIES) {
            return `The payload schema declares more than ${MAX_PAYLOAD_PROPERTIES} properties.`;
          }
        }
        const nextMode: "schema" | "map" | "data" = SUBSCHEMA_MAP_KEYWORDS.has(key)
          ? "map"
          : DATA_ONLY_KEYWORDS.has(key)
            ? "data"
            : "schema";
        const problem = visit(obj[key], depth + 1, `${path}/${key}`, nextMode);
        if (problem) return problem;
      } else if (mode === "map") {
        const problem = visit(obj[key], depth + 1, `${path}/${key}`, "schema");
        if (problem) return problem;
      } else {
        const problem = visit(obj[key], depth + 1, `${path}/${key}`, "data");
        if (problem) return problem;
      }
    }
    return undefined;
  };
  return visit(schema, 0, "#", "schema");
}
