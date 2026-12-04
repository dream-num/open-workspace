import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { STATUS_CODES, createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import {
  CALL_VOICE_RPC, CALL_VOICE_STREAM_METHOD, VOICE_FRAME_HEADER, callVoiceRoutes, callVoiceSigningText, callVoiceStatus, voiceStreamSigned,
  type CallVoiceErrorBody, type CallVoiceErrorCode,
} from "@open-workspace/core/call-voice-service";
import { CallVoiceRefusal, type CallVoiceService } from "./registry.ts";
import { acceptWebSocket, isWebSocketRequest } from "./websocket.ts";

/*
 * The service's one way in, as the media service's (services/media/server.ts) with a signing text of its own: the
 * workspace's signed requests, the signed opening of a session's stream, and a readiness check that tells nothing.
 * Nothing here is for a browser, and without the deployment's secret every request ends before its body is looked
 * at as anything but bytes to hash.
 *
 * - A request is `POST /rpc/<method>` with a JSON object, signed with HMAC-SHA-256 over the method, its timestamp,
 *   its nonce and the SHA-256 of the body as it was sent. The timestamp is within `CALL_VOICE_RPC.skewSeconds` of
 *   this clock and a nonce is accepted once. The answer is signed over the request's nonce.
 * - A stream is `GET /sessions/<id>/stream?fence=<n>` asking for a WebSocket, signed the same way as the method
 *   `session.stream` over the text of the id and the fence. The address only repeats them: one that says otherwise
 *   than what was signed is refused, so neither can be changed on the way. A refusal is an ordinary signed answer,
 *   before any upgrade.
 * - This endpoint speaks plain HTTP. Off its own host it stands behind TLS, which the workspace insists on
 *   (`callVoiceAddressProblem`): the signatures prove who asks, they do not hide what people say.
 */

const sha256 = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
export const signCallVoice = (secret: string, part: Parameters<typeof callVoiceSigningText>[0]) =>
  createHmac("sha256", secret).update(callVoiceSigningText(part)).digest("base64url");

export function serveCallVoice(options: { service: CallVoiceService; secret: string; now?: () => number; log?: (line: string) => void }) {
  const { service, secret, now = Date.now } = options;
  if (Buffer.byteLength(secret) < CALL_VOICE_RPC.secretBytes) throw new Error(`The call voice service's secret holds at least ${CALL_VOICE_RPC.secretBytes} bytes.`);
  // Nonces seen within the time a timestamp is accepted, with when each stops mattering.
  const nonces = new Map<string, number>();
  const window = CALL_VOICE_RPC.skewSeconds * 1000;
  const unauthenticated: CallVoiceErrorBody = { error: { code: "unauthenticated", message: "This service answers the workspace it belongs to." } };

  /** An answer's head and body: signed over the request's nonce where the request was the workspace's. */
  function answerOf(body: unknown, signed?: { method: string; nonce: string }) {
    const text = JSON.stringify(body), timestamp = String(now());
    return { text, headers: {
      "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "content-length": String(Buffer.byteLength(text)),
      ...(signed ? {
        [CALL_VOICE_RPC.headers.timestamp]: timestamp,
        [CALL_VOICE_RPC.headers.signature]: signCallVoice(secret, { direction: "response", method: signed.method, timestamp, nonce: signed.nonce, bodySha256: sha256(text) }),
      } : {}),
    } };
  }
  function send(response: ServerResponse, status: number, body: unknown, signed?: { method: string; nonce: string }) {
    const { text, headers } = answerOf(body, signed);
    response.writeHead(status, headers);
    response.end(text);
  }
  const refuse = (response: ServerResponse, code: CallVoiceErrorCode, message: string, signed?: { method: string; nonce: string }) =>
    send(response, callVoiceStatus[code], { error: { code, message } } satisfies CallVoiceErrorBody, signed);

  /** The nonce of a request signed with the secret, within the time a timestamp holds and seen once; otherwise nothing. */
  function verify(request: IncomingMessage, method: string, bytes: Buffer | string) {
    const header = (name: string) => { const value = request.headers[name]; return typeof value === "string" ? value : ""; };
    const timestamp = header(CALL_VOICE_RPC.headers.timestamp), nonce = header(CALL_VOICE_RPC.headers.nonce), signature = header(CALL_VOICE_RPC.headers.signature);
    if (!/^\d{1,16}$/.test(timestamp) || !/^[A-Za-z0-9_-]{16,64}$/.test(nonce) || !/^[A-Za-z0-9_-]{43}$/.test(signature)) return undefined;
    const expected = createHmac("sha256", secret).update(callVoiceSigningText({ direction: "request", method, timestamp, nonce, bodySha256: sha256(bytes) })).digest();
    if (!timingSafeEqual(expected, Buffer.from(signature, "base64url"))) return undefined;
    const at = now();
    if (Math.abs(at - Number(timestamp)) > window) return undefined;
    for (const [seen, until] of nonces) { if (until > at) break; nonces.delete(seen); }
    if (nonces.has(nonce)) return undefined;
    nonces.set(nonce, at + 2 * window);
    return nonce;
  }

  /** The body's bytes, or nothing when it is longer than a request may be: the connection is cut where the limit is passed. */
  const body = (request: IncomingMessage) => new Promise<Buffer | undefined>((resolve) => {
    const parts: Buffer[] = [];
    let length = 0;
    request.on("data", (chunk: Buffer) => {
      length += chunk.length;
      if (length > CALL_VOICE_RPC.bodyBytes) { request.socket.destroy(); return resolve(undefined); }
      parts.push(chunk);
    });
    request.on("end", () => resolve(Buffer.concat(parts)));
    request.on("error", () => resolve(undefined));
    request.on("close", () => resolve(undefined));
  });

  async function answer(request: IncomingMessage, response: ServerResponse) {
    const path = (request.url ?? "").split("?")[0];
    if (request.method === "GET" && path === "/" + callVoiceRoutes.ready) return send(response, 200, { ready: true });
    const method = request.method === "POST" && path.startsWith("/rpc/") ? path.slice(5) : undefined;
    // The same answer whether the path, the headers or the signature is what was wrong: a stranger learns nothing.
    if (!method) { request.resume(); return send(response, callVoiceStatus.unauthenticated, unauthenticated); }
    const bytes = await body(request);
    if (!bytes) return;
    const nonce = verify(request, method, bytes);
    if (!nonce) return send(response, callVoiceStatus.unauthenticated, unauthenticated);
    const signed = { method, nonce };
    if (!service.isMethod(method)) return refuse(response, "invalid_request", "There is no such method.", signed);
    let input: unknown;
    try { input = JSON.parse(bytes.toString("utf8")); } catch { return refuse(response, "invalid_request", "The body is one JSON object.", signed); }
    try {
      send(response, 200, await service.handle(method, input), signed);
    } catch (error) {
      if (error instanceof CallVoiceRefusal) return refuse(response, error.code, error.message, signed);
      options.log?.(`${method} failed: ${(error as Error)?.message ?? error}`);
      refuse(response, "unavailable", "The call voice service could not do this.", signed);
    }
  }

  /** An answer on a connection that asked to be upgraded and is not: said, and the connection ended. */
  function refuseUpgrade(socket: Duplex, status: number, bodyValue: unknown, signed?: { method: string; nonce: string }) {
    const { text, headers } = answerOf(bodyValue, signed);
    const lines = Object.entries({ connection: "close", ...headers }).map(([name, value]) => `${name}: ${value}\r\n`).join("");
    socket.end(`HTTP/1.1 ${status} ${STATUS_CODES[status]}\r\n${lines}\r\n${text}`);
  }
  function upgrade(request: IncomingMessage, socket: Duplex, head: Buffer) {
    socket.on("error", () => socket.destroy());
    const url = new URL(request.url ?? "/", "http://service");
    const found = /^\/sessions\/([^/]+)\/stream$/.exec(url.pathname);
    let sessionId = "";
    try { sessionId = decodeURIComponent(found?.[1] ?? ""); } catch { /* An address that does not decode names no session. */ }
    const fenceText = url.searchParams.get("fence") ?? "";
    const fence = /^[1-9]\d{0,15}$/.test(fenceText) ? Number(fenceText) : NaN;
    // What was signed is the canonical text of the id and the fence; the address must say the same.
    const nonce = found && sessionId && Number.isSafeInteger(fence) && isWebSocketRequest(request) ? verify(request, CALL_VOICE_STREAM_METHOD, voiceStreamSigned(sessionId, fence)) : undefined;
    if (!nonce) return refuseUpgrade(socket, callVoiceStatus.unauthenticated, unauthenticated);
    const signed = { method: CALL_VOICE_STREAM_METHOD, nonce };
    try {
      service.streamAllowed(sessionId, fence);
    } catch (error) {
      const refusal = error instanceof CallVoiceRefusal ? error : new CallVoiceRefusal("unavailable", "The call voice service could not do this.");
      return refuseUpgrade(socket, callVoiceStatus[refusal.code], { error: { code: refusal.code, message: refusal.message } } satisfies CallVoiceErrorBody, signed);
    }
    acceptWebSocket(request, socket, head, VOICE_FRAME_HEADER + CALL_VOICE_RPC.frameBytes, (connection) => service.attach(sessionId, fence, connection));
  }

  const server = createServer((request, response) => {
    answer(request, response).catch((error: unknown) => {
      options.log?.(`A request failed: ${(error as Error)?.message ?? error}`);
      if (!response.headersSent) refuse(response, "unavailable", "The call voice service could not do this.");
      else response.destroy();
    });
  });
  server.on("upgrade", upgrade);
  return {
    server,
    listen: (port: number, host: string) => new Promise<number>((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, host, () => { server.off("error", reject); resolve((server.address() as { port: number }).port); });
    }),
    async close() {
      await service.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
