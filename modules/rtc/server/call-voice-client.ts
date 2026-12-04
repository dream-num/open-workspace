import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import {
  CALL_VOICE_RPC, CALL_VOICE_STREAM_METHOD, callVoiceErrors, callVoiceRoutes, callVoiceSigningText, decodeVoiceFrame, encodeVoiceFrame, readVoiceStreamMessage,
  voiceStreamSigned, type CallVoiceErrorCode, type CallVoiceRpc, type CallVoiceRpcMethod, type VoiceFrame, type VoiceStreamMessage,
} from "@open-workspace/core/call-voice-service";

/*
 * The workspace's side of the call voice service (MA2; platform/core/src/call-voice-service.ts;
 * docs/design/agent-host.md, sections 2 and 4), as media-client.ts is for the media service: every request signed,
 * an answer believed only when it is signed with the same secret over this request's nonce, and the address and the
 * secret never part of an answer to anyone.
 *
 * - The stream of a session is opened with the holder's fence, signed as the method `session.stream` over the text
 *   of the session's id and the fence, which the address only repeats. It carries everyone's audio, so the address is
 *   `https` unless it is a loopback address: the settings refuse any other (`callVoiceAddressProblem`).
 * - Each side sends at least a `ping` a second. A stream on which nothing came for `streamIdleSeconds` is ended here
 *   too, so that a holder notices a service that went away within the same three seconds the service gives it.
 * - What comes on the stream is checked as the service checks what it is sent: a frame that does not read, or a
 *   message the workspace says and not the service, ends the stream.
 */

export class CallVoiceError extends Error {
  readonly code: CallVoiceErrorCode | "unreachable";
  constructor(code: CallVoiceErrorCode | "unreachable", message: string) { super(message); this.code = code; }
}
const unreachable = () => new CallVoiceError("unreachable", "The call voice service did not answer.");

export interface CallVoiceSettings { url: string; secret: string; timeoutMs: number }

/** What the stream gives: a frame heard, a message of the service, or that it ended and why. */
export type VoiceStreamItem = { type: "frame"; frame: VoiceFrame } | { type: "message"; message: VoiceStreamMessage } | { type: "closed"; reason: string };

export interface VoiceStream {
  /** What the service sends, in order, until the stream ends. Ends after one `closed`. */
  items(): AsyncIterable<VoiceStreamItem>;
  send(message: VoiceStreamMessage): void;
  sendFrame(frame: VoiceFrame): void;
  close(reason?: string): void;
  readonly open: boolean;
}

export interface CallVoiceClient {
  call<Method extends CallVoiceRpcMethod>(method: Method, request: CallVoiceRpc[Method]["request"], options?: { timeoutMs?: number; signal?: AbortSignal }): Promise<CallVoiceRpc[Method]["response"]>;
  /** Opens a session's stream with the holder's fence. Refused as `stale_fence` where a later holder has it. */
  stream(sessionId: string, fence: number, signal: AbortSignal): Promise<VoiceStream>;
}

const sha256 = (text: string | Buffer) => createHash("sha256").update(text).digest("hex");
const sign = (secret: string, part: Parameters<typeof callVoiceSigningText>[0]) => createHmac("sha256", secret).update(callVoiceSigningText(part)).digest();

/** A WebSocket that takes request headers, as Node's own does: the opening carries its signature in them. */
type HeaderedWebSocket = new (url: string, options: { headers: Record<string, string> }) => WebSocket;

export function callVoiceClient(settings: CallVoiceSettings, send: typeof fetch = fetch, now = Date.now): CallVoiceClient {
  const base = settings.url.endsWith("/") ? settings.url : settings.url + "/";
  const signed = (method: string, body: string) => {
    const timestamp = String(now()), nonce = randomBytes(18).toString("base64url");
    return { nonce, headers: {
      [CALL_VOICE_RPC.headers.timestamp]: timestamp, [CALL_VOICE_RPC.headers.nonce]: nonce,
      [CALL_VOICE_RPC.headers.signature]: sign(settings.secret, { direction: "request", method, timestamp, nonce, bodySha256: sha256(body) }).toString("base64url"),
    } };
  };
  /** A refusal believed only when it is signed: anything else at the address is no answer. */
  function answered<T>(method: string, nonce: string, status: number, timestamp: string, signature: string, text: string): T {
    if (Buffer.byteLength(text) > CALL_VOICE_RPC.bodyBytes) throw unreachable();
    const given = Buffer.from(/^[A-Za-z0-9_-]{43}$/.test(signature) ? signature : "", "base64url");
    const expected = sign(settings.secret, { direction: "response", method, timestamp, nonce, bodySha256: sha256(text) });
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
      if (status === 401) throw new CallVoiceError("unauthenticated", "The call voice service refused the workspace's secret.");
      throw unreachable();
    }
    let parsed: unknown;
    try { parsed = JSON.parse(text); } catch { throw unreachable(); }
    if (status === 200) return parsed as T;
    const error = (parsed as { error?: { code?: string; message?: string } })?.error;
    if (!error || !(callVoiceErrors as readonly string[]).includes(String(error.code))) throw unreachable();
    throw new CallVoiceError(error.code as CallVoiceErrorCode, String(error.message ?? ""));
  }

  return {
    async call(method, request, options = {}) {
      const body = JSON.stringify(request);
      const { nonce, headers } = signed(method, body);
      const limit = AbortSignal.timeout(options.timeoutMs ?? settings.timeoutMs);
      let status: number, text: string, timestamp: string, signature: string;
      try {
        const response = await send(new URL(callVoiceRoutes.rpc(method), base), {
          method: "POST", body, redirect: "error", signal: options.signal ? AbortSignal.any([limit, options.signal]) : limit,
          headers: { "content-type": "application/json", ...headers },
        });
        status = response.status;
        timestamp = response.headers.get(CALL_VOICE_RPC.headers.timestamp) ?? "";
        signature = response.headers.get(CALL_VOICE_RPC.headers.signature) ?? "";
        text = await response.text();
      } catch {
        throw unreachable();
      }
      return answered(method, nonce, status, timestamp, signature, text);
    },

    async stream(sessionId, fence, signal) {
      const { headers } = signed(CALL_VOICE_STREAM_METHOD, voiceStreamSigned(sessionId, fence));
      const url = new URL(callVoiceRoutes.stream(sessionId, fence), base);
      url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
      const socket = new (WebSocket as unknown as HeaderedWebSocket)(url.href, { headers });
      socket.binaryType = "arraybuffer";
      const queue: VoiceStreamItem[] = [];
      let wake: (() => void) | undefined;
      let ended = false, lastReceived = now(), lastSent = now();
      const push = (item: VoiceStreamItem) => { if (ended) return; queue.push(item); if (item.type === "closed") ended = true; wake?.(); };
      const finish = (reason: string) => {
        clearInterval(timer);
        signal.removeEventListener("abort", aborted);
        push({ type: "closed", reason });
        if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) socket.close(1000);
      };
      const aborted = () => finish("aborted");
      const timer = setInterval(() => {
        if (socket.readyState !== WebSocket.OPEN) return;
        if (now() - lastReceived >= CALL_VOICE_RPC.streamIdleSeconds * 1000) return finish("idle");
        if (now() - lastSent >= CALL_VOICE_RPC.streamPingSeconds * 1000) { socket.send(JSON.stringify({ type: "ping" })); lastSent = now(); }
      }, 250);
      timer.unref();

      await new Promise<void>((resolve, reject) => {
        socket.onopen = () => resolve();
        // A refused opening comes as a failed handshake: its signed body is not readable here, so ask the session what holds.
        socket.onerror = () => reject(unreachable());
        if (signal.aborted) reject(signal.reason);
        signal.addEventListener("abort", aborted, { once: true });
      }).catch((error) => { clearInterval(timer); signal.removeEventListener("abort", aborted); throw error; });

      socket.onmessage = (event) => {
        lastReceived = now();
        if (typeof event.data === "string") {
          const read = readVoiceStreamMessage(event.data);
          if ("problem" in read) return finish("A message of the service did not read: " + read.problem);
          if (read.message.type === "ping") return;
          if (read.message.type === "utterance" || read.message.type === "end" || read.message.type === "clear") return finish("The service said what only the workspace says.");
          return push({ type: "message", message: read.message });
        }
        const read = decodeVoiceFrame(new Uint8Array(event.data as ArrayBuffer));
        if ("problem" in read) return finish("A frame of the service did not read: " + read.problem);
        if (read.frame.direction !== "heard") return finish("The service sent a frame to say.");
        push({ type: "frame", frame: read.frame });
      };
      socket.onclose = (event) => finish(event.reason || `closed (${event.code})`);
      socket.onerror = () => finish("failed");

      return {
        get open() { return !ended && socket.readyState === WebSocket.OPEN; },
        send(message) { if (!ended && socket.readyState === WebSocket.OPEN) { socket.send(JSON.stringify(message)); lastSent = now(); } },
        sendFrame(frame) { if (!ended && socket.readyState === WebSocket.OPEN) { socket.send(encodeVoiceFrame(frame)); lastSent = now(); } },
        close: (reason = "closed") => finish(reason),
        async *items() {
          for (;;) {
            const next = queue.shift();
            if (next) { yield next; if (next.type === "closed") return; continue; }
            await new Promise<void>((resolve) => { wake = resolve; });
            wake = undefined;
          }
        },
      };
    },
  };
}
