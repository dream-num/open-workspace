import { toolName, type JsonSchema } from "./capability.ts";

/*
 * The refusals every part of the workspace answers with. A code says what kind of refusal it is, so that a
 * program can act on it; the message says it in words, for the person. Each protocol shows them its own way:
 * HTTP as a status and a body, MCP as a tool result that is an error.
 */
export const errorCodes = [
  "invalid_input", "unauthenticated", "forbidden", "not_found", "conflict", "precondition_failed",
  "unsupported", "not_enabled", "not_configured", "unavailable", "rate_limited", "internal",
] as const;
export type ErrorCode = (typeof errorCodes)[number];

export const resolutions = ["sign_in", "approve_yourself", "ask_resource_owner", "ask_admin", "forbidden_by_policy", "not_enabled"] as const;
export type Resolution = typeof resolutions[number];
export type ResolutionDetail =
  | { resolution: Exclude<Resolution, "forbidden_by_policy">; request?: { id: string; kind?: string; state: string; link: string; expiresAt?: number } }
  | { resolution: "forbidden_by_policy"; rule: string; level: string };

type DetailValue = string | number | boolean | null | DetailValue[] | { [key: string]: DetailValue };

/** Guidance a capability can publish to the caller that was refused (AGF-019). */
export interface ErrorGuidance {
  /** Public facts such as a field and its allowed values, or text from an existing producer. */
  detail?: string | { [key: string]: DetailValue };
  /** The next action for the caller. */
  hint?: string;
  /** Capability ids explicitly referenced by the hint. Other code-formatted text is preserved. */
  hintCapabilities?: readonly string[];
  /** Whether the caller can retry this request. Absence means the producer gave no advice. */
  retryable?: boolean;
  /** Seconds to wait before retrying, when the producer knows the delay. */
  retryAfter?: number;
}

/** What a refusal looks like on the wire. Older producers send only code and message. */
export interface ErrorBody extends ErrorGuidance { code: ErrorCode; message: string }

export const errorBodySchema = {
  type: "object", required: ["code", "message"],
  properties: {
    code: { type: "string", enum: [...errorCodes] }, message: { type: "string" },
    detail: { anyOf: [{
      type: "object", properties: {
        resolution: { enum: [...resolutions] },
        // Where there is a way to ask, the request made for it: its id, its state and the page that decides it (AGP-034).
        request: { type: "object", required: ["id", "state", "link"], properties: { id: { type: "string" }, kind: { type: "string" }, state: { type: "string" }, link: { type: "string" }, expiresAt: { type: "number" } } },
      },
      if: { required: ["resolution"], properties: { resolution: { const: "forbidden_by_policy" } } },
      then: { required: ["rule", "level"], properties: { rule: { type: "string" }, level: { type: "string" } } },
    }, { type: "string" }] }, hint: { type: "string" }, hintCapabilities: { type: "array", items: { type: "string" } }, retryable: { type: "boolean" },
    retryAfter: { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER, description: "Seconds to wait before retrying." },
  },
} satisfies JsonSchema;

export class WorkspaceError extends Error {
  readonly code: ErrorCode;
  readonly #guidance: ErrorGuidance;
  constructor(code: ErrorCode, message: string, guidance: ErrorGuidance = {}) {
    super(message);
    this.name = "WorkspaceError";
    this.code = code;
    const { retryAfter } = guidance;
    if (retryAfter !== undefined && (!Number.isSafeInteger(retryAfter) || retryAfter < 0)) {
      throw new RangeError("retryAfter must be a non-negative whole number of seconds.");
    }
    const resolution = code === "unauthenticated" ? "sign_in" : code === "not_enabled" ? "not_enabled" : undefined;
    let detail = guidance.detail;
    if (resolution && typeof detail !== "string") detail = { ...detail, resolution };
    this.#guidance = { detail, hint: guidance.hint, hintCapabilities: guidance.hintCapabilities?.slice(), retryable: guidance.retryable, retryAfter };
  }

  /** Protocol adapters publish these fields, never a stack or an exception's private context. */
  toBody(): ErrorBody {
    const { detail, hint, hintCapabilities, retryable, retryAfter } = this.#guidance;
    return {
      code: this.code, message: this.message,
      ...(detail !== undefined && { detail }), ...(hint !== undefined && { hint }),
      ...(hintCapabilities !== undefined && { hintCapabilities: [...hintCapabilities] }), ...(retryable !== undefined && { retryable }), ...(retryAfter !== undefined && { retryAfter }),
    };
  }
}

export const isWorkspaceError = (error: unknown): error is WorkspaceError => error instanceof WorkspaceError;

/** A capability's id between backticks, as hints name them, and how each way in names a capability. */
const NAMED = /`([a-z][a-z0-9]*(?:\.[a-z][a-z0-9]*){2,})`/g;
export type HintChannel = "http" | "mcp" | "cli";

/**
 * A hint in the terms of one way in: the capabilities it names become MCP tools (`drive_file_list`) or commands
 * (`open-workspace drive file list`); over HTTP they stay ids, as the routes have them.
 */
export function hintFor(hint: string, channel: HintChannel, capabilities: Iterable<string> = []) {
  if (channel === "http") return hint;
  const named = new Set(capabilities);
  return hint.replace(NAMED, (original, id: string) => !named.has(id) ? original : channel === "mcp" ? `\`${toolName(id)}\`` : `\`open-workspace ${id.split(".").join(" ")}\``);
}

/** Protocols include retry guidance even when the original producer supplied only an error code. */
export function errorForChannel(error: WorkspaceError, channel: HintChannel): ErrorBody {
  const body = error.toBody();
  return {
    ...body,
    retryable: body.retryable ?? (body.code === "unavailable" || body.code === "rate_limited"),
    ...(body.hint && { hint: hintFor(body.hint, channel, body.hintCapabilities) }),
  };
}
