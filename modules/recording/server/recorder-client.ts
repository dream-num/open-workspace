import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { Readable } from "node:stream";
import {
  RECORDER_OBJECT_METHOD, RECORDER_RPC, RECORDER_SPEECH_INPUT, RECORDER_SPEECH_METHOD, recorderRpcErrors, recorderRpcSigningText, recorderServiceRoutes,
  type RecorderRpc, type RecorderRpcErrorCode, type RecorderRpcMethod, type RecorderSpeechInput, type RecorderSpeechWindows,
} from "@open-workspace/core/recorder-service";

/*
 * The workspace's side of the recorder's protocol (platform/core/src/recorder-service.ts; RTC-038, RTC-061), as
 * rtc's media-client is for the media service: every request signed, an answer believed only when it is signed with
 * the same secret over this request's nonce, and the address and the secret never part of an answer to anyone.
 * Bytes of an object are not signed: the caller checks them against the SHA-256 the signed manifest named.
 */

export class RecorderError extends Error {
  readonly code: RecorderRpcErrorCode | "unreachable";
  constructor(code: RecorderRpcErrorCode | "unreachable", message: string) { super(message); this.code = code; }
}
const unreachable = () => new RecorderError("unreachable", "The recorder did not answer.");

export interface RecorderSettings { url: string; secret: string; timeoutMs: number }
export interface RecorderClient {
  call<Method extends RecorderRpcMethod>(method: Method, request: RecorderRpc[Method]["request"], options?: { timeoutMs?: number; signal?: AbortSignal }): Promise<RecorderRpc[Method]["response"]>;
  /** Receive a signed manifest and a bounded binary stream from the same private request. */
  prepareSpeech?(input: RecorderSpeechInput, source: Readable, signal: AbortSignal,
    receive: (plan: RecorderSpeechWindows, windows: AsyncIterable<Buffer>) => Promise<void>): Promise<void>;
  /** The bytes of a finished object, as they come. */
  object(recordingId: string, name: string, signal?: AbortSignal): Promise<Readable>;
}

const sha256 = (text: string | Buffer) => createHash("sha256").update(text).digest("hex");
const sign = (secret: string, part: Parameters<typeof recorderRpcSigningText>[0]) => createHmac("sha256", secret).update(recorderRpcSigningText(part)).digest();

export function recorderClient(settings: RecorderSettings, send: typeof fetch = fetch, now = Date.now): RecorderClient {
  const base = settings.url.endsWith("/") ? settings.url : settings.url + "/";
  const signed = (method: string, body: string) => {
    const timestamp = String(now()), nonce = randomBytes(18).toString("base64url");
    return { timestamp, nonce, headers: {
      [RECORDER_RPC.headers.timestamp]: timestamp, [RECORDER_RPC.headers.nonce]: nonce,
      [RECORDER_RPC.headers.signature]: sign(settings.secret, { direction: "request", method, timestamp, nonce, bodySha256: sha256(body) }).toString("base64url"),
    } };
  };
  function verify(method: string, nonce: string, status: number, timestamp: string, signature: string, body: string | Buffer) {
    const given = Buffer.from(/^[A-Za-z0-9_-]{43}$/.test(signature) ? signature : "", "base64url");
    const expected = sign(settings.secret, { direction: "response", method, timestamp, nonce, bodySha256: sha256(body) });
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
      if (status === 401) throw new RecorderError("unauthenticated", "The recorder refused the workspace's secret.");
      throw unreachable();
    }
  }
  return {
    async prepareSpeech(input, source, signal, receive) {
      const method = RECORDER_SPEECH_METHOD, metadata = JSON.stringify(input);
      const { nonce, headers } = signed(method, metadata);
      const request = { method: "POST", redirect: "error" as const, signal, duplex: "half" as const, body: source,
        headers: { ...headers, "content-type": "audio/ogg", "content-length": String(input.size), [RECORDER_SPEECH_INPUT]: Buffer.from(metadata).toString("base64url") } };
      let response: Response;
      try { response = await send(new URL(recorderServiceRoutes.speech, base), request); }
      catch { signal.throwIfAborted(); throw unreachable(); }
      if (!response.body) throw unreachable();
      const reader = response.body.getReader();
      let rest = Buffer.alloc(0);
      // The manifest's own size precedes it, then each binary window uses its signed length.
      async function read(size: number) {
        const value = Buffer.allocUnsafe(size);
        for (let at = 0; at < size;) {
          if (!rest.length) {
            const next = await reader.read();
            if (next.done) throw unreachable();
            rest = Buffer.from(next.value.buffer, next.value.byteOffset, next.value.byteLength);
          }
          const n = rest.copy(value, at);
          rest = rest.subarray(n);
          at += n;
        }
        return value;
      }
      try {
        if (response.status !== 200) {
          const chunks: Uint8Array[] = [];
          let size = 0;
          for (;;) {
            const part = await reader.read();
            if (part.done) break;
            size += part.value.byteLength;
            if (size > RECORDER_RPC.bodyBytes) throw unreachable();
            chunks.push(part.value);
          }
          const body = Buffer.concat(chunks);
          verify(method, nonce, response.status, response.headers.get(RECORDER_RPC.headers.timestamp) ?? "", response.headers.get(RECORDER_RPC.headers.signature) ?? "", body);
          const error = JSON.parse(body.toString()).error;
          if (!(recorderRpcErrors as readonly string[]).includes(error?.code)) throw unreachable();
          throw new RecorderError(error.code, String(error.message));
        }
        const length = (await read(4)).readUInt32BE();
        if (!length || length > RECORDER_RPC.bodyBytes) throw unreachable();
        const body = await read(length);
        verify(method, nonce, response.status, response.headers.get(RECORDER_RPC.headers.timestamp) ?? "", response.headers.get(RECORDER_RPC.headers.signature) ?? "", body);
        const plan: RecorderSpeechWindows = JSON.parse(body.toString());
        if (!Array.isArray(plan?.entries) || !plan.entries.length) throw unreachable();
        async function* windows() {
          for (const { object } of plan.entries) {
            if (!Number.isSafeInteger(object.size) || object.size <= 0 || object.size > 25_000_000) throw unreachable();
            const bytes = await read(object.size);
            if (sha256(bytes) !== object.sha256) throw new RecorderError("conflict", "The returned speech window does not match its signed digest.");
            yield bytes;
          }
          if (rest.length || !(await reader.read()).done) throw unreachable();
        }
        await receive(plan, windows());
      } finally { await reader.cancel().catch(() => undefined); }
    },
    async call(method, request, options = {}) {
      const body = JSON.stringify(request);
      const { nonce, headers } = signed(method, body);
      const limit = AbortSignal.timeout(options.timeoutMs ?? settings.timeoutMs);
      let status: number, text: string, answered: string, signature: string;
      try {
        const response = await send(new URL(recorderServiceRoutes.rpc(method), base), {
          method: "POST", body, redirect: "error", signal: options.signal ? AbortSignal.any([limit, options.signal]) : limit,
          headers: { "content-type": "application/json", ...headers },
        });
        status = response.status;
        answered = response.headers.get(RECORDER_RPC.headers.timestamp) ?? "";
        signature = response.headers.get(RECORDER_RPC.headers.signature) ?? "";
        text = await response.text();
      } catch {
        throw unreachable();
      }
      if (Buffer.byteLength(text) > RECORDER_RPC.bodyBytes) throw unreachable();
      // An answer that does not prove the secret is not the recorder's: nothing in it is believed, not even a refusal.
      verify(method, nonce, status, answered, signature, text);
      let parsed: unknown;
      try { parsed = JSON.parse(text); } catch { throw unreachable(); }
      if (status === 200) return parsed as RecorderRpc[typeof method]["response"];
      const error = (parsed as { error?: { code?: string; message?: string } })?.error;
      if (!error || !(recorderRpcErrors as readonly string[]).includes(String(error.code))) throw unreachable();
      throw new RecorderError(error.code as RecorderRpcErrorCode, String(error.message ?? ""));
    },
    async object(recordingId, name, signal) {
      const { headers } = signed(RECORDER_OBJECT_METHOD, "");
      let response: Response;
      try {
        response = await send(new URL(recorderServiceRoutes.object(recordingId, name), base), { method: "GET", redirect: "error", headers, ...(signal ? { signal } : {}) });
      } catch {
        throw unreachable();
      }
      if (response.status === 404) throw new RecorderError("not_found", "The recorder has no such object.");
      if (response.status !== 200 || !response.body) throw unreachable();
      return Readable.fromWeb(response.body as import("node:stream/web").ReadableStream<Uint8Array>);
    },
  };
}
