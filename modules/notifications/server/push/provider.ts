import type { PushPayload, PushService } from "@open-workspace/core/notification";
import type { StoredDevice } from "../repository.ts";

/*
 * What every push service is asked the same way (K3). A message is what the phone shows, already in its person's
 * language, and the published payload the app reads (platform/core/src/notification.ts). A provider turns it into its
 * service's request and says what became of it; the server never claims a push was delivered, only that the service
 * took it (RTC-056).
 */

export interface PushMessage {
  title: string;
  body?: string;
  payload: PushPayload;
  /** `high` wakes the phone. */
  urgency: "normal" | "high";
  /** A later message with the same id replaces this one on the phone: the notification's id, or the call's. */
  collapse: string;
  /** How long the service keeps it for a phone it cannot reach, in seconds. */
  ttlSeconds: number;
  /** Groups a phone's notifications: the app they come from. */
  thread: string;
  /** The person's unread notifications, for the app's badge. */
  badge: number;
  /** Shows nothing: it tells the app to stop ringing. */
  silent?: boolean;
}

export interface PushResult {
  /**
   * `sent`: the service took it. `gone`: the service no longer knows the device, which is then revoked. `retry`: busy
   * or out of reach. `failed`: refused in a way another attempt does not change. `unconfigured`: the deployment has no
   * credentials for the service.
   */
  state: "sent" | "gone" | "retry" | "failed" | "unconfigured";
  detail?: string;
  /** With `retry`: not before this many milliseconds. */
  afterMs?: number;
}

/** A provider's settings in effect for the organization it sends for: values, secrets, and the addresses it calls. */
export interface PushSettings {
  value(key: string): Promise<string | undefined>;
  secret(key: string): Promise<string | undefined>;
}

export interface PushProvider {
  service: PushService;
  /** The settings without which nothing is sent, for the status report: none missing means it is set up. */
  needs: string[];
  send(device: StoredDevice, message: PushMessage, settings: PushSettings): Promise<PushResult>;
  close?(): void;
}

/** How long a request to a push service may take. */
export const PUSH_TIMEOUT_MS = 15_000;

/** The payload as the services that carry only strings take it. */
export const dataOf = (message: PushMessage): Record<string, string> => ({ ow: JSON.stringify(message.payload) });

export const unconfigured = (service: string): PushResult => ({ state: "unconfigured", detail: `No credentials are set for ${service}.` });

/** What a status means when the service gave no better reason: busy and unreachable are tried again. */
export function byStatus(status: number, detail: string, retryAfter?: string | null): PushResult {
  if (status === 429 || status >= 500) {
    const seconds = Number(retryAfter);
    return { state: "retry", detail, ...(Number.isFinite(seconds) && seconds > 0 ? { afterMs: seconds * 1000 } : {}) };
  }
  return { state: "failed", detail };
}

export interface Answer { status: number; body: unknown; text: string; retryAfter: string | null }

/** One request to a service over HTTP/1.1, answered with what it said; a network failure is a `retry`. */
export async function request(url: string, init: { headers?: Record<string, string>; json?: unknown; form?: Record<string, string> }): Promise<Answer | PushResult> {
  try {
    const response = await fetch(url, {
      method: "POST", signal: AbortSignal.timeout(PUSH_TIMEOUT_MS), redirect: "error",
      headers: { ...(init.form ? { "content-type": "application/x-www-form-urlencoded" } : { "content-type": "application/json" }), ...init.headers },
      body: init.form ? new URLSearchParams(init.form).toString() : JSON.stringify(init.json ?? {}),
    });
    const text = await response.text();
    let body: unknown;
    try { body = JSON.parse(text); } catch { body = undefined; }
    return { status: response.status, body, text: text.slice(0, 300), retryAfter: response.headers.get("retry-after") };
  } catch (error) {
    return { state: "retry", detail: `The push service could not be reached: ${(error as Error).message}` };
  }
}
export const isResult = (value: Answer | PushResult): value is PushResult => "state" in value;

/** Tokens a service gives for a while, kept until shortly before they end, one per set of credentials. */
export function tokenCache(now: () => number = Date.now) {
  const kept = new Map<string, { token: string; until: number }>();
  return {
    async get(key: string, fetchToken: () => Promise<{ token: string; seconds: number } | PushResult>): Promise<string | PushResult> {
      const known = kept.get(key);
      if (known && known.until > now()) return known.token;
      const fresh = await fetchToken();
      if ("state" in fresh) return fresh;
      kept.set(key, { token: fresh.token, until: now() + Math.max(30, fresh.seconds - 60) * 1000 });
      return fresh.token;
    },
    forget(key: string) { kept.delete(key); },
  };
}
