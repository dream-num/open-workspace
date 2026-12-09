import { WorkspaceError } from "./errors.ts";
import type { JsonSchema } from "./capability.ts";
import { GRADED_OUTCOME_STATES, type GradedOutcomeState } from "./outcomes-stages.ts";

/*
 * Part Y.6 & Y.7 (BP79; XSY-BP-006, XSY-BP-007, XSY-BP-AT-04):
 * - Health of outside paths, per-connection circuit breakers, stewards & optional outside contacts
 *   (strictly manual contact only — never auto-emailed).
 * - Outside agents judged strictly by outcomes (Y.3, isolating `unknown`) & feedback (X),
 *   with optional OpenTelemetry GenAI semantic conventions (`gen_ai.*`) when provided and
 *   `"no internal telemetry"` when absent, working 100% with zero workspace model configured (P.3).
 */

export const BREAKER_STATES = ["closed", "open", "half_open"] as const;
export type BreakerState = (typeof BREAKER_STATES)[number];

export const CREDENTIAL_ISSUE_KINDS = [
  "none",
  "refused_signin",
  "oauth_refresh_error",
  "aging_key",
] as const;
export type CredentialIssueKind = (typeof CREDENTIAL_ISSUE_KINDS)[number];

export const OUTSIDE_AGENT_CHANNELS = ["mcp", "a2a", "http"] as const;
export type OutsideAgentChannel = (typeof OUTSIDE_AGENT_CHANNELS)[number];

export const OUTSIDE_AGENT_STATUSES = ["ok", "error", "refused"] as const;
export type OutsideAgentStatus = (typeof OUTSIDE_AGENT_STATUSES)[number];

export const OUTSIDE_AGENT_FEEDBACK_VERDICTS = ["positive", "negative", "neutral"] as const;
export type OutsideAgentFeedbackVerdict = (typeof OUTSIDE_AGENT_FEEDBACK_VERDICTS)[number];

export const NO_INTERNAL_TELEMETRY_LABEL = "no internal telemetry" as const;
export const OTEL_GENAI_TELEMETRY_LABEL = "otel_genai" as const;
export const OUTSIDE_AGENT_TELEMETRY_LABELS = [
  OTEL_GENAI_TELEMETRY_LABEL,
  NO_INTERNAL_TELEMETRY_LABEL,
] as const;
export type OutsideAgentTelemetryLabel = (typeof OUTSIDE_AGENT_TELEMETRY_LABELS)[number];

export const DEFAULT_FAILURE_THRESHOLD = 5;
export const DEFAULT_OPEN_DURATION_MS = 60_000;
export const MAX_OTEL_GENAI_PAYLOAD_BYTES = 8_192;
export const MAX_OTEL_GENAI_STRING_LENGTH = 128;

export const OUTSIDE_HEALTH_CAPABILITIES = {
  get: "automation.health.get",
  list: "automation.health.list",
  configureSteward: "automation.health.configureSteward",
  recordObservation: "automation.health.recordObservation",
  probe: "automation.health.probe",
  resetBreaker: "automation.health.resetBreaker",
} as const;

export const OUTSIDE_HEALTH_EVENTS = {
  breakerOpened: "automation.breaker.opened",
  breakerClosed: "automation.breaker.closed",
} as const;

export const OUTSIDE_AGENT_TELEMETRY_CAPABILITIES = {
  record: "automation.outsideAgents.telemetry.record",
  summary: "automation.outsideAgents.telemetry.summary",
} as const;

export interface OutsideContact {
  name?: string;
  email?: string;
  note?: string;
}

export interface OutsideConnectionHealth {
  workspaceId: string;
  connectionId: string;
  breakerState: BreakerState;
  failureThreshold: number;
  openDurationMs: number;
  consecutiveFailures: number;
  rollingSuccessCount: number;
  rollingErrorCount: number;
  rollingLatencySumMs: number;
  rollingLatencyCount: number;
  credentialIssueKind: CredentialIssueKind;
  credentialIssueAt?: number;
  overdueCallbackCount: number;
  syncLagMs?: number;
  stewardUserIds: string[];
  stewardGroupIds: string[];
  outsideContact?: OutsideContact;
  activeIncidentId?: string;
  openedAt?: number;
  nextProbeAt?: number;
  lastError?: string;
  lastCheckedAt?: number;
  updatedAt: number;
}

export interface OutsideConnectionHealthView extends OutsideConnectionHealth {
  connectionName?: string;
  connectionKind?: "flow_connection" | "connector" | "data_connection" | "unknown";
  errorRate: number;
  averageLatencyMs: number | null;
  heldRunsCount: number;
  stewards?: { userId: string; name?: string }[];
  outsideContactAutoEmailDisabled: true;
}

export interface OutsideBreakerHeldRun {
  id: string;
  workspaceId: string;
  connectionId: string;
  flowRunId: string;
  taskId?: string;
  reason: string;
  heldAt: number;
  resumedAt?: number;
}

export interface ExtractedOtelGenAiTelemetry {
  telemetryPresent: boolean;
  telemetryLabel: OutsideAgentTelemetryLabel;
  genAiSystem?: string;
  genAiRequestModel?: string;
  genAiInputTokens?: number;
  genAiOutputTokens?: number;
  genAiCostUsd?: number;
}

export interface OutsideAgentTelemetryRecord extends ExtractedOtelGenAiTelemetry {
  id: string;
  workspaceId: string;
  agentId: string;
  grantId?: string;
  actorUserId?: string;
  decisionId?: string;
  correlationId?: string;
  channel: OutsideAgentChannel;
  operationName: string;
  status: OutsideAgentStatus;
  gradedOutcome?: GradedOutcomeState;
  feedbackVerdict?: OutsideAgentFeedbackVerdict;
  durationMs?: number;
  recordedAt: number;
  metadata?: Record<string, unknown>;
}

export interface OutsideAgentQualityEntry {
  agentId: string;
  totalCalls: number;
  okCount: number;
  errorCount: number;
  refusedCount: number;
  telemetryPresentCount: number;
  noTelemetryCount: number;
  telemetryLabel: OutsideAgentTelemetryLabel | "mixed";
  knownOutcomesCount: number;
  succeededOutcomesCount: number;
  inFlightOutcomesCount: number;
  unknownOutcomesCount: number;
  unknownOutcomeRate: number;
  outcomeSuccessRate: number | null;
  feedbackCount: number;
  positiveFeedbackCount: number;
  negativeFeedbackCount: number;
  neutralFeedbackCount: number;
  positiveFeedbackRate: number | null;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalCostUsd: number;
  modelsSeen: string[];
  systemsSeen: string[];
  averageDurationMs: number | null;
  /** Outside agents are strictly evaluated on outcomes and feedback — never penalized for lacking internal telemetry. */
  telemetryPenalized: false;
}

export interface OutsideAgentTelemetrySummary {
  workspaceId: string;
  modelFreeEvaluation: true;
  totalCalls: number;
  agents: OutsideAgentQualityEntry[];
}

export function isBreakerState(value: unknown): value is BreakerState {
  return typeof value === "string" && (BREAKER_STATES as readonly string[]).includes(value);
}

export function isCredentialIssueKind(value: unknown): value is CredentialIssueKind {
  return typeof value === "string" && (CREDENTIAL_ISSUE_KINDS as readonly string[]).includes(value);
}

export function computeErrorRate(successCount: number, errorCount: number): number {
  const total = Math.max(0, successCount) + Math.max(0, errorCount);
  if (total === 0) return 0;
  return Number((Math.max(0, errorCount) / total).toFixed(4));
}

export function computeAverageLatencyMs(sumMs: number, count: number): number | null {
  if (count <= 0) return null;
  return Math.round(Math.max(0, sumMs) / count);
}

function validateOtelString(raw: unknown, fieldName: string): string {
  if (typeof raw !== "string") {
    throw new WorkspaceError("invalid_input", `OpenTelemetry field "${fieldName}" must be a non-empty string.`);
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_OTEL_GENAI_STRING_LENGTH) {
    throw new WorkspaceError(
      "invalid_input",
      `OpenTelemetry field "${fieldName}" must be 1..${MAX_OTEL_GENAI_STRING_LENGTH} characters.`,
    );
  }
  if (/[\r\n\0]/.test(trimmed)) {
    throw new WorkspaceError("invalid_input", `OpenTelemetry field "${fieldName}" contains forbidden control characters.`);
  }
  return trimmed;
}

function validateOtelNonNegInt(raw: unknown, fieldName: string): number {
  const parsed = typeof raw === "string" && raw.trim() !== "" ? Number(raw.trim()) : raw;
  if (typeof parsed !== "number" || !Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed < 0 || parsed > 1_000_000_000) {
    throw new WorkspaceError("invalid_input", `OpenTelemetry field "${fieldName}" must be a non-negative integer.`);
  }
  return parsed;
}

function validateOtelNonNegNumber(raw: unknown, fieldName: string): number {
  const parsed = typeof raw === "string" && raw.trim() !== "" ? Number(raw.trim()) : raw;
  if (typeof parsed !== "number" || !Number.isFinite(parsed) || parsed < 0 || parsed > 1_000_000) {
    throw new WorkspaceError("invalid_input", `OpenTelemetry field "${fieldName}" must be a non-negative finite number.`);
  }
  return Number(parsed.toFixed(6));
}

function readHeaderValue(headers: Record<string, unknown>, name: string): string | undefined {
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() !== name) continue;
    if (Array.isArray(v)) {
      const first = v.find((item) => typeof item === "string" && item.trim().length > 0);
      return typeof first === "string" ? first : undefined;
    }
    if (typeof v === "string") return v;
    if (v !== undefined && v !== null) {
      throw new WorkspaceError("invalid_input", `Header "${name}" must be a string.`);
    }
  }
  return undefined;
}

const utf8Encoder = new TextEncoder();

export function utf8ByteLength(value: string): number {
  return utf8Encoder.encode(value).byteLength;
}

function isDirectGenAiKey(key: string): boolean {
  return key === "gen_ai.system"
    || key === "genAiSystem"
    || key === "gen_ai.request.model"
    || key === "genAiRequestModel"
    || key === "gen_ai.usage.input_tokens"
    || key === "genAiInputTokens"
    || key === "gen_ai.usage.output_tokens"
    || key === "genAiOutputTokens"
    || key === "gen_ai.usage.cost"
    || key === "gen_ai.usage.cost_usd"
    || key === "genAiCostUsd"
    || key.startsWith("gen_ai.")
    || key === "gen_ai"
    || key === "genai";
}

function hasGenAiTelemetryInObject(obj: Record<string, unknown>, depth = 0): boolean {
  if (depth > 4) return false;
  for (const [rawKey, value] of Object.entries(obj)) {
    if (value === undefined || value === null) continue;
    const key = rawKey.trim();
    if (isDirectGenAiKey(key)) return true;
    if ((key === "otel" || key === "telemetry") && typeof value === "object" && !Array.isArray(value)) {
      if (hasGenAiTelemetryInObject(value as Record<string, unknown>, depth + 1)) return true;
    }
  }
  return false;
}

function extractGenAiMetaSlice(obj: Record<string, unknown>): Record<string, unknown> {
  const slice: Record<string, unknown> = {};
  for (const [rawKey, value] of Object.entries(obj)) {
    if (value === undefined || value === null) continue;
    const key = rawKey.trim();
    if (isDirectGenAiKey(key)) {
      slice[key] = value;
    } else if ((key === "otel" || key === "telemetry") && typeof value === "object" && !Array.isArray(value)) {
      if (hasGenAiTelemetryInObject(value as Record<string, unknown>, 1)) {
        slice[key] = value;
      }
    }
  }
  return slice;
}

function collectOtelFieldsFromObject(
  obj: Record<string, unknown>,
  into: Partial<Record<"system" | "model" | "inputTokens" | "outputTokens" | "costUsd", unknown>>,
  depth = 0,
): void {
  if (depth > 4) {
    throw new WorkspaceError("invalid_input", "OpenTelemetry GenAI telemetry payload exceeds maximum nesting depth.");
  }
  for (const [rawKey, value] of Object.entries(obj)) {
    if (value === undefined || value === null) continue;
    const key = rawKey.trim();
    if (key === "gen_ai.system" || key === "genAiSystem") {
      into.system = value;
    } else if (key === "gen_ai.request.model" || key === "genAiRequestModel") {
      into.model = value;
    } else if (key === "gen_ai.usage.input_tokens" || key === "genAiInputTokens") {
      into.inputTokens = value;
    } else if (key === "gen_ai.usage.output_tokens" || key === "genAiOutputTokens") {
      into.outputTokens = value;
    } else if (key === "gen_ai.usage.cost" || key === "gen_ai.usage.cost_usd" || key === "genAiCostUsd") {
      into.costUsd = value;
    } else if (key === "gen_ai" || key === "genai") {
      if (typeof value !== "object" || Array.isArray(value)) {
        throw new WorkspaceError("invalid_input", `OpenTelemetry "${key}" container must be a JSON object.`);
      }
      collectOtelFieldsFromObject(value as Record<string, unknown>, into, depth + 1);
    } else if (
      (key === "otel" || key === "telemetry")
      && typeof value === "object"
      && !Array.isArray(value)
    ) {
      collectOtelFieldsFromObject(value as Record<string, unknown>, into, depth + 1);
    }
  }
}

/**
 * Extracts optional OpenTelemetry GenAI semantic conventions (`gen_ai.*`) from MCP `_meta`,
 * A2A task metadata, or inbound HTTP headers (`x-otel-genai-*` / `x-otel-genai` JSON).
 * Rejects malformed or oversized payloads with `WorkspaceError("invalid_input")`.
 * When `onlyIfGenAiPresent` is true (global MCP/HTTP middleware), unrelated non-GenAI `_meta`
 * keys and large non-GenAI blobs are ignored so unrelated tool calls are never broken.
 * When absent, ALWAYS returns `{ telemetryPresent: false, telemetryLabel: "no internal telemetry" }`.
 */
export function extractOtelGenAiTelemetry(source: {
  meta?: unknown;
  onlyIfGenAiPresent?: boolean;
  headers?: Record<string, unknown>;
  explicit?: {
    genAiSystem?: unknown;
    genAiRequestModel?: unknown;
    genAiInputTokens?: unknown;
    genAiOutputTokens?: unknown;
    genAiCostUsd?: unknown;
  };
}): ExtractedOtelGenAiTelemetry {
  const raw: Partial<Record<"system" | "model" | "inputTokens" | "outputTokens" | "costUsd", unknown>> = {};

  if (source.meta !== undefined && source.meta !== null) {
    if (source.onlyIfGenAiPresent) {
      if (typeof source.meta === "object" && !Array.isArray(source.meta)) {
        const metaObj = source.meta as Record<string, unknown>;
        if (hasGenAiTelemetryInObject(metaObj)) {
          const genAiSlice = extractGenAiMetaSlice(metaObj);
          let serialized: string;
          try {
            serialized = JSON.stringify(genAiSlice);
          } catch {
            throw new WorkspaceError("invalid_input", "OpenTelemetry _meta payload is not valid JSON.");
          }
          if (utf8ByteLength(serialized) > MAX_OTEL_GENAI_PAYLOAD_BYTES) {
            throw new WorkspaceError(
              "invalid_input",
              `OpenTelemetry _meta payload exceeds maximum allowed size (${MAX_OTEL_GENAI_PAYLOAD_BYTES} bytes).`,
            );
          }
          collectOtelFieldsFromObject(genAiSlice, raw, 0);
        }
      }
    } else {
      if (typeof source.meta !== "object" || Array.isArray(source.meta)) {
        throw new WorkspaceError("invalid_input", "OpenTelemetry _meta payload must be a JSON object.");
      }
      let serialized: string;
      try {
        serialized = JSON.stringify(source.meta);
      } catch {
        throw new WorkspaceError("invalid_input", "OpenTelemetry _meta payload is not valid JSON.");
      }
      if (utf8ByteLength(serialized) > MAX_OTEL_GENAI_PAYLOAD_BYTES) {
        throw new WorkspaceError(
          "invalid_input",
          `OpenTelemetry _meta payload exceeds maximum allowed size (${MAX_OTEL_GENAI_PAYLOAD_BYTES} bytes).`,
        );
      }
      collectOtelFieldsFromObject(source.meta as Record<string, unknown>, raw, 0);
    }
  }

  if (source.headers) {
    const jsonHeader = readHeaderValue(source.headers, "x-otel-genai");
    if (jsonHeader !== undefined && jsonHeader.trim() !== "") {
      if (utf8ByteLength(jsonHeader) > MAX_OTEL_GENAI_PAYLOAD_BYTES) {
        throw new WorkspaceError(
          "invalid_input",
          `Header "x-otel-genai" exceeds maximum allowed size (${MAX_OTEL_GENAI_PAYLOAD_BYTES} bytes).`,
        );
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(jsonHeader);
      } catch {
        throw new WorkspaceError("invalid_input", 'Header "x-otel-genai" must contain valid JSON.');
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new WorkspaceError("invalid_input", 'Header "x-otel-genai" must decode to a JSON object.');
      }
      collectOtelFieldsFromObject(parsed as Record<string, unknown>, raw, 0);
    }
    const hSystem = readHeaderValue(source.headers, "x-otel-genai-system");
    if (hSystem !== undefined && hSystem.trim() !== "") raw.system = hSystem;
    const hModel = readHeaderValue(source.headers, "x-otel-genai-request-model")
      ?? readHeaderValue(source.headers, "x-otel-genai-model");
    if (hModel !== undefined && hModel.trim() !== "") raw.model = hModel;
    const hIn = readHeaderValue(source.headers, "x-otel-genai-input-tokens");
    if (hIn !== undefined && hIn.trim() !== "") raw.inputTokens = hIn;
    const hOut = readHeaderValue(source.headers, "x-otel-genai-output-tokens");
    if (hOut !== undefined && hOut.trim() !== "") raw.outputTokens = hOut;
    const hCost = readHeaderValue(source.headers, "x-otel-genai-cost")
      ?? readHeaderValue(source.headers, "x-otel-genai-cost-usd");
    if (hCost !== undefined && hCost.trim() !== "") raw.costUsd = hCost;
  }

  if (source.explicit) {
    if (source.explicit.genAiSystem !== undefined) raw.system = source.explicit.genAiSystem;
    if (source.explicit.genAiRequestModel !== undefined) raw.model = source.explicit.genAiRequestModel;
    if (source.explicit.genAiInputTokens !== undefined) raw.inputTokens = source.explicit.genAiInputTokens;
    if (source.explicit.genAiOutputTokens !== undefined) raw.outputTokens = source.explicit.genAiOutputTokens;
    if (source.explicit.genAiCostUsd !== undefined) raw.costUsd = source.explicit.genAiCostUsd;
  }

  const hasAny = raw.system !== undefined
    || raw.model !== undefined
    || raw.inputTokens !== undefined
    || raw.outputTokens !== undefined
    || raw.costUsd !== undefined;

  if (!hasAny) {
    return {
      telemetryPresent: false,
      telemetryLabel: NO_INTERNAL_TELEMETRY_LABEL,
    };
  }

  return {
    telemetryPresent: true,
    telemetryLabel: OTEL_GENAI_TELEMETRY_LABEL,
    ...(raw.system !== undefined ? { genAiSystem: validateOtelString(raw.system, "gen_ai.system") } : {}),
    ...(raw.model !== undefined ? { genAiRequestModel: validateOtelString(raw.model, "gen_ai.request.model") } : {}),
    ...(raw.inputTokens !== undefined ? { genAiInputTokens: validateOtelNonNegInt(raw.inputTokens, "gen_ai.usage.input_tokens") } : {}),
    ...(raw.outputTokens !== undefined ? { genAiOutputTokens: validateOtelNonNegInt(raw.outputTokens, "gen_ai.usage.output_tokens") } : {}),
    ...(raw.costUsd !== undefined ? { genAiCostUsd: validateOtelNonNegNumber(raw.costUsd, "gen_ai.usage.cost") } : {}),
  };
}

// ---------------------------------------------------------------------------
// JSON Schemas
// ---------------------------------------------------------------------------

const nonempty: JsonSchema = { type: "string", minLength: 1 };
const nonNegInt: JsonSchema = { type: "integer", minimum: 0 };

export const outsideContactSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    name: { type: "string", maxLength: 160, description: "Optional outside contact person or vendor team name." },
    email: { type: "string", maxLength: 240, description: "Optional outside contact email address (display-only; never emailed automatically)." },
    note: { type: "string", maxLength: 1000, description: "Optional escalation or support instructions for stewards." },
  },
};

export const outsideConnectionHealthViewSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "workspaceId",
    "connectionId",
    "breakerState",
    "failureThreshold",
    "openDurationMs",
    "consecutiveFailures",
    "rollingSuccessCount",
    "rollingErrorCount",
    "rollingLatencySumMs",
    "rollingLatencyCount",
    "credentialIssueKind",
    "overdueCallbackCount",
    "stewardUserIds",
    "stewardGroupIds",
    "updatedAt",
    "errorRate",
    "averageLatencyMs",
    "heldRunsCount",
    "outsideContactAutoEmailDisabled",
  ],
  properties: {
    workspaceId: nonempty,
    connectionId: nonempty,
    connectionName: { type: "string" },
    connectionKind: { type: "string", enum: ["flow_connection", "connector", "data_connection", "unknown"] },
    breakerState: { type: "string", enum: [...BREAKER_STATES] },
    failureThreshold: { type: "integer", minimum: 1 },
    openDurationMs: { type: "integer", minimum: 100 },
    consecutiveFailures: nonNegInt,
    rollingSuccessCount: nonNegInt,
    rollingErrorCount: nonNegInt,
    rollingLatencySumMs: nonNegInt,
    rollingLatencyCount: nonNegInt,
    credentialIssueKind: { type: "string", enum: [...CREDENTIAL_ISSUE_KINDS] },
    credentialIssueAt: nonNegInt,
    overdueCallbackCount: nonNegInt,
    syncLagMs: nonNegInt,
    stewardUserIds: { type: "array", items: nonempty },
    stewardGroupIds: { type: "array", items: nonempty },
    stewards: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["userId"],
        properties: {
          userId: nonempty,
          name: { type: "string" },
        },
      },
    },
    outsideContact: outsideContactSchema,
    activeIncidentId: nonempty,
    openedAt: nonNegInt,
    nextProbeAt: nonNegInt,
    lastError: { type: "string" },
    lastCheckedAt: nonNegInt,
    updatedAt: nonNegInt,
    errorRate: { type: "number", minimum: 0, maximum: 1 },
    averageLatencyMs: { type: ["integer", "null"] },
    heldRunsCount: nonNegInt,
    outsideContactAutoEmailDisabled: { const: true },
  },
};

export const outsideAgentTelemetryRecordSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "id",
    "workspaceId",
    "agentId",
    "channel",
    "operationName",
    "status",
    "telemetryPresent",
    "telemetryLabel",
    "recordedAt",
  ],
  properties: {
    id: nonempty,
    workspaceId: nonempty,
    agentId: nonempty,
    grantId: nonempty,
    actorUserId: nonempty,
    decisionId: nonempty,
    correlationId: nonempty,
    channel: { type: "string", enum: [...OUTSIDE_AGENT_CHANNELS] },
    operationName: nonempty,
    status: { type: "string", enum: [...OUTSIDE_AGENT_STATUSES] },
    gradedOutcome: { type: "string", enum: [...GRADED_OUTCOME_STATES] },
    feedbackVerdict: { type: "string", enum: [...OUTSIDE_AGENT_FEEDBACK_VERDICTS] },
    telemetryPresent: { type: "boolean" },
    telemetryLabel: { type: "string", enum: [...OUTSIDE_AGENT_TELEMETRY_LABELS] },
    genAiSystem: nonempty,
    genAiRequestModel: nonempty,
    genAiInputTokens: nonNegInt,
    genAiOutputTokens: nonNegInt,
    genAiCostUsd: { type: "number", minimum: 0 },
    durationMs: nonNegInt,
    recordedAt: nonNegInt,
    metadata: { type: "object", additionalProperties: true },
  },
};

export const outsideAgentTelemetrySummarySchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["workspaceId", "modelFreeEvaluation", "totalCalls", "agents"],
  properties: {
    workspaceId: nonempty,
    modelFreeEvaluation: { const: true },
    totalCalls: nonNegInt,
    agents: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: [
          "agentId",
          "totalCalls",
          "okCount",
          "errorCount",
          "refusedCount",
          "telemetryPresentCount",
          "noTelemetryCount",
          "telemetryLabel",
          "knownOutcomesCount",
          "succeededOutcomesCount",
          "inFlightOutcomesCount",
          "unknownOutcomesCount",
          "unknownOutcomeRate",
          "outcomeSuccessRate",
          "feedbackCount",
          "positiveFeedbackCount",
          "negativeFeedbackCount",
          "neutralFeedbackCount",
          "positiveFeedbackRate",
          "totalInputTokens",
          "totalOutputTokens",
          "totalCostUsd",
          "modelsSeen",
          "systemsSeen",
          "averageDurationMs",
          "telemetryPenalized",
        ],
        properties: {
          agentId: nonempty,
          totalCalls: nonNegInt,
          okCount: nonNegInt,
          errorCount: nonNegInt,
          refusedCount: nonNegInt,
          telemetryPresentCount: nonNegInt,
          noTelemetryCount: nonNegInt,
          telemetryLabel: { type: "string", enum: [OTEL_GENAI_TELEMETRY_LABEL, NO_INTERNAL_TELEMETRY_LABEL, "mixed"] },
          knownOutcomesCount: nonNegInt,
          succeededOutcomesCount: nonNegInt,
          inFlightOutcomesCount: nonNegInt,
          unknownOutcomesCount: nonNegInt,
          unknownOutcomeRate: { type: "number", minimum: 0, maximum: 1 },
          outcomeSuccessRate: { type: ["number", "null"] },
          feedbackCount: nonNegInt,
          positiveFeedbackCount: nonNegInt,
          negativeFeedbackCount: nonNegInt,
          neutralFeedbackCount: nonNegInt,
          positiveFeedbackRate: { type: ["number", "null"] },
          totalInputTokens: nonNegInt,
          totalOutputTokens: nonNegInt,
          totalCostUsd: { type: "number", minimum: 0 },
          modelsSeen: { type: "array", items: nonempty },
          systemsSeen: { type: "array", items: nonempty },
          averageDurationMs: { type: ["integer", "null"] },
          telemetryPenalized: { const: false },
        },
      },
    },
  },
};
