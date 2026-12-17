import { APICallError, JSONParseError, NoObjectGeneratedError, RetryError, TypeValidationError } from "ai";
import type { ModelUsage } from "@open-workspace/server-core/models";

/** Why a provider did not answer. `refused` and `failed` are its answer; `rate_limited` asks to come back later. */
export class ProviderFailure extends Error {
  readonly kind: "rate_limited" | "refused" | "failed" | "invalid_output" | "aborted";
  readonly status?: number;
  readonly temporary: boolean;
  readonly retryAfterMs?: number;
  readonly usage?: ModelUsage;
  constructor(kind: ProviderFailure["kind"], message: string, options: { status?: number; retryAfterMs?: number; temporary?: boolean; usage?: ModelUsage } = {}) {
    super(message);
    this.name = "ProviderFailure";
    this.kind = kind;
    this.status = options.status;
    this.temporary = options.temporary ?? false;
    this.retryAfterMs = options.retryAfterMs;
    this.usage = options.usage;
  }
}

/** `Retry-After` in seconds or as a date, or the `retry-after-ms` some providers send. */
export function retryAfterOf(headers: Record<string, string | undefined> | undefined, now = Date.now()): number | undefined {
  const lower = Object.fromEntries(Object.entries(headers ?? {}).map(([name, value]) => [name.toLowerCase(), value]));
  const milliseconds = Number(lower["retry-after-ms"]);
  if (lower["retry-after-ms"] && Number.isFinite(milliseconds)) return Math.max(0, milliseconds);
  const value = lower["retry-after"]?.trim();
  if (!value) return undefined;
  if (/^\d+(\.\d+)?$/.test(value)) return Math.round(Number(value) * 1000);
  const date = Date.parse(value);
  return Number.isNaN(date) ? undefined : Math.max(0, date - now);
}

/** What went wrong, in the module's terms. The key is never part of a message. */
export function failureOf(error: unknown, signal?: AbortSignal): ProviderFailure {
  if (error instanceof ProviderFailure) return error;
  if (RetryError.isInstance(error)) return failureOf(error.lastError, signal);
  if (NoObjectGeneratedError.isInstance(error)) {
    const invalid = error.finishReason === "stop" && (JSONParseError.isInstance(error.cause) || TypeValidationError.isInstance(error.cause));
    return new ProviderFailure(invalid ? "invalid_output" : "failed", "The provider did not return a complete value matching the requested schema.", { usage: error.usage });
  }
  if (signal?.aborted || (error instanceof Error && error.name === "AbortError")) return new ProviderFailure("aborted", "The call was stopped.");
  if (APICallError.isInstance(error)) {
    const status = error.statusCode;
    if (status === 429) return new ProviderFailure("rate_limited", "The provider is rate-limiting this model.", { status, retryAfterMs: retryAfterOf(error.responseHeaders) });
    if (status === 401) return new ProviderFailure("refused", "The provider refused the key (401).", { status });
    if (status === 403) return new ProviderFailure("refused", "The provider denied access (403).", { status });
    if (status !== undefined && status >= 400 && status < 500) return new ProviderFailure("refused", `The provider did not accept the request (${status}).`, { status });
    if (status !== undefined) return new ProviderFailure("failed", `The provider failed (${status}).`, { status, temporary: status >= 500 });
    return new ProviderFailure("failed", "The provider could not be reached.", { temporary: true });
  }
  return new ProviderFailure("failed", "The provider could not complete the request.");
}

export function httpFailure(response: Response): ProviderFailure {
  const status = response.status;
  if (status === 429) {
    const headers: Record<string, string | undefined> = {};
    response.headers.forEach((value, key) => { headers[key] = value; });
    return new ProviderFailure("rate_limited", "The provider is rate-limiting this model.", { status, retryAfterMs: retryAfterOf(headers) });
  }
  if (status === 401) return new ProviderFailure("refused", "The provider refused the key (401).", { status });
  if (status === 403) return new ProviderFailure("refused", "The provider denied access (403).", { status });
  if (status >= 400 && status < 500) return new ProviderFailure("refused", `The provider did not accept the request (${status}).`, { status });
  return new ProviderFailure("failed", `The provider failed (${status}).`, { status, temporary: status >= 500 });
}
