/*
 * The refusals every part of the workspace answers with. A code says what kind of refusal it is, so that a
 * program can act on it; the message says it in words, for the person. Each protocol shows them its own way:
 * HTTP as a status and a body, MCP as a tool result that is an error, the command line as an exit code.
 *
 * An agent acts on a refusal by what comes with it (AGF-019, decision 0035): `detail` says what is at fault (the
 * fields and the values allowed, the scope missing, the resource and its state), `hint` what to do next, and
 * `retryable` with `retryAfter` whether sending the same call again may succeed, and when. The fields are optional so
 * that refusals written before them still are refusals; the pipeline fills them in where it knows them
 * (platform/server-core/src/capabilities.ts).
 */
export const errorCodes = [
  "invalid_input", "unauthenticated", "forbidden", "not_found", "conflict", "precondition_failed",
  "unsupported", "not_enabled", "not_configured", "unavailable", "rate_limited", "internal",
] as const;
export type ErrorCode = (typeof errorCodes)[number];

/**
 * What is at fault, for a program to act on: the fields and the values they may take, the scopes missing, the
 * resource and its state. Its keys are open; the ones below are the ones every part means the same by. A refusal
 * written before this existed may carry a sentence instead, as a flow's run does.
 */
export interface ErrorDetail {
  /** The input fields at fault, by their path (`rows.0.1`, `sheet`). */
  fields?: string[];
  /** The values a field may take, by its path, when they are few enough to list. */
  allowed?: Record<string, unknown[]>;
  /** The scopes the caller's token lacks. */
  scopes?: string[];
  /** The resource the refusal is about, by its type and id. */
  resource?: { type: string; id: string };
  /** The state that stops it: a capability's availability, a task's state, a resource's lock. */
  state?: string;
  [key: string]: unknown;
}

/** What a refusal looks like on the wire. */
export interface ErrorBody {
  code: ErrorCode;
  /** One sentence that says what is wrong. */
  message: string;
  detail?: ErrorDetail | string;
  /**
   * What to do next. A capability it names is written as its id between backticks (`` `drive.file.list` ``), which
   * each way in shows as its own: a tool's name over MCP, a command on the command line.
   */
  hint?: string;
  /** Whether the same call, sent again unchanged, may succeed. */
  retryable?: boolean;
  /** Seconds to wait before sending it again, when known. */
  retryAfter?: number;
}

/** What a refusal may carry besides its code and its message. */
export type ErrorAdvice = Omit<ErrorBody, "code" | "message">;

export class WorkspaceError extends Error {
  readonly code: ErrorCode;
  readonly detail?: ErrorBody["detail"];
  readonly hint?: string;
  readonly retryable?: boolean;
  readonly retryAfter?: number;
  constructor(code: ErrorCode, message: string, advice: ErrorAdvice = {}) {
    super(message);
    this.name = "WorkspaceError";
    this.code = code;
    if (advice.detail !== undefined) this.detail = advice.detail;
    if (advice.hint !== undefined) this.hint = advice.hint;
    if (advice.retryable !== undefined) this.retryable = advice.retryable;
    if (advice.retryAfter !== undefined) this.retryAfter = advice.retryAfter;
  }
}

export const isWorkspaceError = (error: unknown): error is WorkspaceError => error instanceof WorkspaceError;

/**
 * Whether a refusal of this kind may pass if the same call is sent again, when the refusal does not say: only for a
 * server out of reach for a moment or a limit reached, as Google's guidance on retrying its APIs has it (AIP-194).
 * Everything else needs something changed first.
 */
export const retryableByDefault = (code: ErrorCode) => code === "unavailable" || code === "rate_limited";

/** A refusal as it goes on the wire: its code, its message and whatever it carries, with `retryable` always said. */
export function errorBody(error: Pick<WorkspaceError, "code" | "message"> & ErrorAdvice): ErrorBody {
  const { code, message, detail, hint, retryable, retryAfter } = error;
  return {
    code, message, ...(detail !== undefined ? { detail } : {}), ...(hint ? { hint } : {}),
    retryable: retryable ?? retryableByDefault(code), ...(retryAfter !== undefined ? { retryAfter } : {}),
  };
}

/** The JSON Schema of `ErrorBody`, for the description of the HTTP API and for programs that check what they read. */
export const errorSchema = {
  type: "object",
  required: ["code", "message"],
  properties: {
    code: { type: "string", enum: [...errorCodes], description: "The kind of refusal, for a program to act on." },
    message: { type: "string", description: "One sentence that says what is wrong." },
    detail: {
      description: "What is at fault: the fields and the values allowed, the scopes missing, the resource and its state.",
      anyOf: [{
        type: "object", additionalProperties: true,
        properties: {
          fields: { type: "array", items: { type: "string" } },
          allowed: { type: "object", additionalProperties: { type: "array" } },
          scopes: { type: "array", items: { type: "string" } },
          resource: { type: "object", properties: { type: { type: "string" }, id: { type: "string" } }, required: ["type", "id"] },
          state: { type: "string" },
        },
      }, { type: "string" }],
    },
    hint: { type: "string", description: "What to do next. A capability it names is its id between backticks." },
    retryable: { type: "boolean", description: "Whether the same call, sent again unchanged, may succeed." },
    retryAfter: { type: "number", description: "Seconds to wait before sending it again." },
  },
} as const;

/** A capability's id between backticks, as hints name them, and how each way in names a capability. */
const NAMED = /`([a-z][a-z0-9]*(?:\.[a-z][a-z0-9]*){2,})`/g;
export type HintChannel = "http" | "mcp" | "cli";

/**
 * A hint in the terms of one way in: the capabilities it names become MCP tools (`drive_file_list`) or commands
 * (`open-workspace drive file list`); over HTTP they stay ids, as the routes have them.
 */
export function hintFor(hint: string, channel: HintChannel) {
  if (channel === "http") return hint;
  return hint.replace(NAMED, (_, id: string) => channel === "mcp" ? `\`${id.replaceAll(".", "_")}\`` : `\`open-workspace ${id.split(".").join(" ")}\``);
}
