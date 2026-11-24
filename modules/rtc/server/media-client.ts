import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import {
  MEDIA_RPC, mediaRpcErrors, mediaRpcSigningText, mediaServiceRoutes,
  type MediaRpc, type MediaRpcErrorBody, type MediaRpcErrorCode, type MediaRpcMethod,
} from "@open-workspace/core/media-service";

/*
 * The workspace's side of the media service's RPC (platform/core/src/media-service.ts; RTC-020, RTC-021, RTC-023).
 *
 * - Every request is signed with the deployment's secret, and an answer counts only when it is signed with the same
 *   secret over this request's nonce: an answer from anything else at that address is `unreachable`, never data.
 * - A request has a time limit. Running out of it says nothing about whether the service did the thing (RTC-020):
 *   `settled` asks what became of the operation and, when it never arrived, sends it once more under the same
 *   operation id, which the service answers once however often it comes.
 * - The address and the secret stay on the server: neither is ever part of an answer to a client, or of an error.
 */

/** A refusal by the service, or `unreachable` when no genuine answer came in time. */
export class MediaServiceError extends Error {
  readonly code: MediaRpcErrorCode | "unreachable";
  readonly subject?: MediaRpcErrorBody["error"]["subject"];
  constructor(code: MediaRpcErrorCode | "unreachable", message: string, subject?: MediaRpcErrorBody["error"]["subject"]) {
    super(message);
    this.code = code;
    if (subject) this.subject = subject;
  }
}
const unreachable = () => new MediaServiceError("unreachable", "The media service did not answer.");

export interface MediaServiceSettings { url: string; secret: string; timeoutMs: number }
export interface MediaServiceClient {
  call<Method extends MediaRpcMethod>(method: Method, request: MediaRpc[Method]["request"], options?: { timeoutMs?: number; signal?: AbortSignal }): Promise<MediaRpc[Method]["response"]>;
  /** Calls a method that carries an `operationId`, and learns its real result when the answer does not come (RTC-020). */
  settled<Method extends MediaRpcMethod>(method: Method, request: MediaRpc[Method]["request"] & { operationId: string }): Promise<MediaRpc[Method]["response"]>;
}

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const sign = (secret: string, part: Parameters<typeof mediaRpcSigningText>[0]) => createHmac("sha256", secret).update(mediaRpcSigningText(part)).digest();

export function mediaServiceClient(settings: MediaServiceSettings, send: typeof fetch = fetch, now = Date.now): MediaServiceClient {
  const base = settings.url.endsWith("/") ? settings.url : settings.url + "/";
  async function call<Method extends MediaRpcMethod>(method: Method, request: MediaRpc[Method]["request"], options: { timeoutMs?: number; signal?: AbortSignal } = {}) {
    const body = JSON.stringify(request);
    const timestamp = String(now()), nonce = randomBytes(18).toString("base64url");
    const limit = AbortSignal.timeout(options.timeoutMs ?? settings.timeoutMs);
    let status: number, text: string, answered: string, signature: string;
    try {
      const response = await send(new URL(mediaServiceRoutes.rpc(method), base), {
        method: "POST", body, redirect: "error", signal: options.signal ? AbortSignal.any([limit, options.signal]) : limit,
        headers: {
          "content-type": "application/json",
          [MEDIA_RPC.headers.timestamp]: timestamp, [MEDIA_RPC.headers.nonce]: nonce,
          [MEDIA_RPC.headers.signature]: sign(settings.secret, { direction: "request", method, timestamp, nonce, bodySha256: sha256(body) }).toString("base64url"),
        },
      });
      status = response.status;
      answered = response.headers.get(MEDIA_RPC.headers.timestamp) ?? "";
      signature = response.headers.get(MEDIA_RPC.headers.signature) ?? "";
      text = await response.text();
    } catch {
      throw unreachable();
    }
    if (Buffer.byteLength(text) > MEDIA_RPC.bodyBytes) throw unreachable();
    // An answer that does not prove the secret is not the service's: nothing in it is believed, not even its refusal.
    const given = Buffer.from(/^[A-Za-z0-9_-]{43}$/.test(signature) ? signature : "", "base64url");
    const expected = sign(settings.secret, { direction: "response", method, timestamp: answered, nonce, bodySha256: sha256(text) });
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
      if (status === 401) throw new MediaServiceError("unauthenticated", "The media service refused the workspace's secret.");
      throw unreachable();
    }
    let parsed: unknown;
    try { parsed = JSON.parse(text); } catch { throw unreachable(); }
    if (status === 200) return parsed as MediaRpc[Method]["response"];
    const error = (parsed as Partial<MediaRpcErrorBody>)?.error;
    if (!error || !(mediaRpcErrors as readonly string[]).includes(error.code)) throw unreachable();
    throw new MediaServiceError(error.code, String(error.message ?? ""), error.subject);
  }
  return {
    call,
    async settled(method, request) {
      for (let attempt = 0; ; attempt++) {
        try { return await call(method, request); } catch (error) {
          if (!(error instanceof MediaServiceError) || error.code !== "unreachable") throw error;
        }
        // The answer did not come. That is not a failure of the operation: ask what became of it.
        const known = await call("operation.get", { operationId: request.operationId });
        if (known.state === "done") return known.response as MediaRpc[typeof method]["response"];
        if (known.state === "failed") throw new MediaServiceError(known.error.code, known.error.message, known.error.subject);
        if (attempt >= 1) throw unreachable();
      }
    },
  };
}
