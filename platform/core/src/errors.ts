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

/** What a refusal looks like on the wire. */
export interface ErrorBody { code: ErrorCode; message: string }

export class WorkspaceError extends Error {
  readonly code: ErrorCode;
  constructor(code: ErrorCode, message: string) {
    super(message);
    this.name = "WorkspaceError";
    this.code = code;
  }
}

export const isWorkspaceError = (error: unknown): error is WorkspaceError => error instanceof WorkspaceError;
