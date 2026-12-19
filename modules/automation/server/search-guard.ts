import type { SharedCooldowns } from "@open-workspace/server-core/cluster/repository";
import { retryAfter } from "@open-workspace/server-core/subscriptions/webhooks";
import { RetryLater } from "@open-workspace/server-core/tasks";
import { Unreachable, OutsideTimeout, type OutsideTransport } from "./outside.ts";

export function quotaError(data: unknown, text = "") {
  function field(value: unknown, key: string) {
    return value && typeof value === "object" ? (value as Record<string, unknown>)[key] : undefined;
  }
  return [field(data, "code"), field(field(data, "error"), "code"), field(data, "error"), field(field(data, "error"), "message"), field(data, "message"), text].some(value =>
    value === 429 || (typeof value === "string" && /\b(?:rate ?limit(?:ed|ing)?|too many requests|quota exceeded)\b/i.test(value.replace(/[_-]/g, " "))));
}

export type SearchGuard = ReturnType<typeof createSearchGuard>;

/** A deployment shares only the grant digest and deadline. All measures
 * have fixed names, independent of query, account, tenant and endpoint. */
export function createSearchGuard(now: () => number, shared?: SharedCooldowns) {
  const local = new Map<string, number>();
  const counts = {
    search_operations_total: 0, search_requests_total: 0, search_rate_limited_total: 0,
    search_cooldown_blocked_total: 0, search_cooldown_errors_total: 0, search_timeouts_total: 0,
    search_catalog_retries_total: 0, search_catalog_failures_total: 0,
    search_http_retries_total: 0, search_incomplete_total: 0,
  };

  function remember(grant: string, delay: number) {
    const at = now();
    if (!local.has(grant) && local.size >= 10_000) {
      for (const [key, until] of local) if (until <= at) local.delete(key);
      const oldest = local.keys().next().value;
      if (oldest !== undefined && local.size >= 10_000) local.delete(oldest);
    }
    local.set(grant, Math.max(at + delay, local.get(grant) ?? 0));
  }

  function operation(grant: string, timeoutMs: number) {
    counts.search_operations_total++;
    const deadline = now() + timeoutMs;
    let expired = false;
    let transient = false;
    let incomplete = false;
    let blocked: RetryLater | undefined;

    function timeout() {
      if (!expired) counts.search_timeouts_total++;
      expired = true;
      return new OutsideTimeout("The search deadline expired.");
    }

    function remaining() {
      if (blocked) throw blocked;
      const left = deadline - now();
      if (expired || left <= 0) throw timeout();
      return Math.min(timeoutMs, left);
    }

    function stop(delay: number): never {
      blocked = new RetryLater("The search service asked to wait.", delay);
      throw blocked;
    }

    // A stalled store must not leave an HTTP caller waiting indefinitely.
    // Ignore late reads. A late write may still extend the shared deadline.
    async function bounded(task: Promise<number>) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([task, new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(timeout()), remaining());
        })]);
      } finally {
        clearTimeout(timer);
      }
    }

    async function recordLimit(header?: string | string[]) {
      counts.search_rate_limited_total++;
      const wait = retryAfter(Array.isArray(header) ? header[0] : header, now());
      let delay = Math.min(Math.max(wait ?? 30_000, 1000), 24 * 60 * 60 * 1000);
      remember(grant, delay);
      if (shared) {
        try {
          delay = Math.max(delay, await bounded(shared.extend(grant, delay)));
        } catch {
          counts.search_cooldown_errors_total++;
        }
      }
      return delay;
    }

    async function defer(header?: string | string[]): Promise<never> {
      return stop(await recordLimit(header));
    }

    async function check() {
      remaining();
      let delay = (local.get(grant) ?? 0) - now();
      if (delay <= 0 && shared) {
        try {
          delay = await bounded(shared.remaining(grant));
        } catch {
          counts.search_cooldown_errors_total++;
          if (expired) throw timeout();
          throw new RetryLater("The shared search deadline is unavailable.", 1000, { unavailable: true });
        }
        if (delay > 0) remember(grant, delay);
      }
      if (delay > 0) {
        counts.search_cooldown_blocked_total++;
        stop(delay);
      }
    }

    function wrap(send: OutsideTransport, authorize?: () => Promise<void>): OutsideTransport {
      return async request => {
        // Check again before each leg. A different replica can be limited
        // while this session is still negotiating its tool catalog.
        await check();
        // A grant can change during the shared read. Keep authorization
        // as the last asynchronous step before the actual transmission.
        if (authorize) await authorize();
        const budget = remaining();
        counts.search_requests_total++;
        transient = false;
        const answer = await send({ ...request, timeoutMs: budget }).catch(error => {
          if (error instanceof OutsideTimeout || request.signal?.aborted || now() >= deadline) throw timeout();
          transient = error instanceof Unreachable;
          throw error;
        });
        transient = answer.status === 502 || answer.status === 503;
        const header = answer.headers["retry-after"];
        if (answer.status === 429 || (answer.status === 503 && header !== undefined)) return defer(header);
        if (answer.status === 408 || answer.status === 504) throw timeout();
        remaining();
        if (answer.truncated) {
          incomplete = true;
          counts.search_incomplete_total++;
          throw new Unreachable("The search returned a partial response.");
        }
        return answer;
      };
    }

    return {
      remaining, wrap, defer, recordLimit,
      catalogFailed() { counts.search_catalog_failures_total++; },
      retryCatalog() {
        // Only discovery may reopen a session after a transient failure.
        if (!transient || expired || blocked || incomplete || deadline <= now()) return false;
        counts.search_catalog_retries_total++;
        transient = false;
        return true;
      },
      canRetry: () => !incomplete && !expired && !blocked,
      retry() { counts.search_http_retries_total++; },
      failed(error: unknown) {
        if (blocked) throw blocked;
        // RequestTimeout from the SDK also covers HTTP 202 without a reply.
        if (error && typeof error === "object" && "code" in error && error.code === -32001) timeout();
      },
    };
  }

  return { operation, measures: () => ({ ...counts }) };
}
