import { createHmac } from "node:crypto";
import { WorkspaceError, type ErrorCode } from "@open-workspace/core/errors";

/*
 * The media provider (RtcProvider; requirements, section 8.1, RTC-003, RTC-005, RTC-061): the API's side of the media
 * service's internal RPC. The media service (services/media) runs mediasoup's workers, routers and transports in a
 * process of its own, reached by URL; the API never hosts a worker and never forwards a packet. Another engine, one in
 * Rust say, answers the same protocol.
 *
 * The protocol: `POST <url>/rpc` with `{ method, operationId?, call, epoch, endpoint?, payload }`, signed with the shared
 * secret over the timestamp and the body (`x-media-timestamp`, `x-media-signature`), answered `{ ok: true, result }` or
 * `{ ok: false, error: { code, message } }`; `GET <url>/health` says what the service is. Every command names the call
 * and the media epoch it acts in, and the service keeps every transport, producer and consumer in a registry keyed by
 * call, endpoint and epoch, so that nobody reaches another call's object and an old epoch acts on nothing (RTC-019,
 * RTC-024). A command that made something and timed out is looked up by its operation id (RTC-020).
 */

export interface MediaHealth {
  ok: boolean;
  reason?: string;
  /** The service's node id, which a room binding names. */
  node?: string;
  version?: string;
  workers?: number;
  rooms?: number;
  /** The address the service announces to browsers, and how it listens (RTC-033). */
  announcedAddress?: string;
  listen?: { webRtcServer: boolean; udp?: number[]; tcp?: number[]; ports?: string };
}

export interface MediaInput {
  call: string;
  epoch: number;
  endpoint?: string;
  operationId?: string;
  payload?: Record<string, unknown>;
}

/** What the media service refused, with its code; `stale_epoch` when the command names an old epoch. */
export class MediaRefusal extends Error {
  readonly code: ErrorCode | "stale_epoch";
  constructor(code: ErrorCode | "stale_epoch", message: string) {
    super(message);
    this.name = "MediaRefusal";
    this.code = code;
  }
}

export interface MediaProvider {
  readonly id: string;
  /** Where the service is and how to sign, or `undefined` when this deployment has none (RTC-059). */
  settings(): Promise<{ url: string; secret: string } | undefined>;
  health(): Promise<MediaHealth>;
  /** One command. A refusal is a `MediaRefusal`; an unreachable service a `WorkspaceError` of `unavailable`. */
  call<T>(method: string, input: MediaInput): Promise<T>;
}

export const mediaSignature = (secret: string, timestamp: string, body: string) => createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex");

/** How long one command may take before it counts as lost and is looked up. */
const COMMAND_MS = 8_000;

export function httpMedia(options: { settings(): Promise<{ url: string; secret: string } | undefined>; now?: () => number; timeoutMs?: number }): MediaProvider {
  const now = options.now ?? Date.now;
  const timeout = options.timeoutMs ?? COMMAND_MS;
  const notConfigured = () => new WorkspaceError("not_configured", "No media service is set up for calls, so they carry no audio or video. An administrator sets WORKSPACE_RTC_MEDIA_URL and WORKSPACE_RTC_MEDIA_SECRET.");

  async function post(url: string, secret: string, body: string, signal: AbortSignal) {
    const timestamp = String(now());
    const response = await fetch(`${url.replace(/\/$/, "")}/rpc`, {
      method: "POST", body, signal,
      headers: { "content-type": "application/json", "x-media-timestamp": timestamp, "x-media-signature": mediaSignature(secret, timestamp, body) },
    });
    const answer = await response.json().catch(() => undefined) as { ok?: boolean; result?: unknown; error?: { code?: string; message?: string } } | undefined;
    if (answer?.ok) return answer.result;
    if (answer?.error) throw new MediaRefusal((answer.error.code ?? "internal") as ErrorCode, answer.error.message ?? "The media service refused.");
    throw new WorkspaceError("unavailable", `The media service answered ${response.status}.`);
  }

  return {
    id: "mediasoup",
    settings: options.settings,
    async health() {
      const settings = await options.settings();
      if (!settings) return { ok: false, reason: notConfigured().message };
      try {
        const response = await fetch(`${settings.url.replace(/\/$/, "")}/health`, { signal: AbortSignal.timeout(3_000) });
        if (!response.ok) return { ok: false, reason: `The media service answered ${response.status}.` };
        return { ...(await response.json() as MediaHealth), ok: true };
      } catch (error) {
        return { ok: false, reason: `The media service at its address does not answer: ${error instanceof Error ? error.message : String(error)}.` };
      }
    },
    async call<T>(method: string, input: MediaInput) {
      const settings = await options.settings();
      if (!settings) throw notConfigured();
      const body = JSON.stringify({ method, ...input, payload: input.payload ?? {} });
      try {
        return await post(settings.url, settings.secret, body, AbortSignal.timeout(timeout)) as T;
      } catch (error) {
        if (error instanceof MediaRefusal || error instanceof WorkspaceError) throw error;
        // Lost on the way, or late: what it did is looked up by its operation, never assumed (RTC-020).
        if (input.operationId) {
          try {
            const found = await post(settings.url, settings.secret, JSON.stringify({ method: "operation.get", call: input.call, epoch: input.epoch, operationId: input.operationId, payload: {} }), AbortSignal.timeout(timeout)) as { state: string; result?: unknown };
            if (found.state === "done") return found.result as T;
          } catch { /* the service is out of reach: said below */ }
        }
        throw new WorkspaceError("unavailable", `The media service did not answer ${method}: ${error instanceof Error ? error.message : String(error)}.`);
      }
    },
  };
}
