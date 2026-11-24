import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { MEDIA_RPC, mediaRpcSigningText, mediaRpcStatus, mediaServiceRoutes, type MediaRpcErrorBody, type MediaRpcErrorCode } from "@open-workspace/core/media-service";
import { MediaRpcError, type MediaService } from "./registry.ts";

/*
 * The service's one way in (RTC-021, RTC-023): the workspace's signed requests, and a readiness check that tells
 * nothing. Nothing here is for a browser: it answers no CORS preflight, and without the deployment's secret every
 * request ends before its body is looked at as anything but bytes to hash.
 *
 * - A request is `POST /rpc/<method>` with a JSON object. Its signature is HMAC-SHA-256, with the shared secret,
 *   over the method, its timestamp, its nonce and the SHA-256 of the body exactly as it was sent
 *   (platform/core/src/media-service.ts). The signature is compared in constant time.
 * - The timestamp must be within `MEDIA_RPC.skewSeconds` of this clock, and a nonce is accepted once in that time:
 *   a request that was captured cannot be sent again. Making things is idempotent besides, by `operationId`.
 * - The answer is signed over the request's nonce, so the workspace does not take an answer from whoever happens to
 *   listen at the address it was given.
 * - The body is read up to `MEDIA_RPC.bodyBytes` and no further.
 */

const sha256 = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
export const signMediaRpc = (secret: string, part: Parameters<typeof mediaRpcSigningText>[0]) =>
  createHmac("sha256", secret).update(mediaRpcSigningText(part)).digest("base64url");

export function serveMedia(options: { service: MediaService; secret: string; now?: () => number; log?: (line: string) => void }) {
  const { service, secret, now = Date.now } = options;
  if (Buffer.byteLength(secret) < MEDIA_RPC.secretBytes) throw new Error(`The media service's secret holds at least ${MEDIA_RPC.secretBytes} bytes.`);
  // Nonces seen within the time a timestamp is accepted, with when each stops mattering.
  const nonces = new Map<string, number>();
  const window = MEDIA_RPC.skewSeconds * 1000;

  function send(response: ServerResponse, status: number, body: unknown, signed?: { method: string; nonce: string }) {
    const text = JSON.stringify(body);
    const timestamp = String(now());
    response.writeHead(status, {
      "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "content-length": Buffer.byteLength(text),
      ...(signed ? {
        [MEDIA_RPC.headers.timestamp]: timestamp,
        [MEDIA_RPC.headers.signature]: signMediaRpc(secret, { direction: "response", method: signed.method, timestamp, nonce: signed.nonce, bodySha256: sha256(text) }),
      } : {}),
    });
    response.end(text);
  }
  const refuse = (response: ServerResponse, code: MediaRpcErrorCode, message: string, signed?: { method: string; nonce: string }, subject?: MediaRpcErrorBody["error"]["subject"]) =>
    send(response, mediaRpcStatus[code], { error: { code, message, ...(subject ? { subject } : {}) } } satisfies MediaRpcErrorBody, signed);

  /** The body's bytes, or nothing when it is longer than a request may be: the connection is cut where the limit is passed. */
  const body = (request: IncomingMessage) => new Promise<Buffer | undefined>((resolve) => {
    const parts: Buffer[] = [];
    let length = 0;
    request.on("data", (chunk: Buffer) => {
      length += chunk.length;
      if (length > MEDIA_RPC.bodyBytes) { request.socket.destroy(); return resolve(undefined); }
      parts.push(chunk);
    });
    request.on("end", () => resolve(Buffer.concat(parts)));
    request.on("error", () => resolve(undefined));
    request.on("close", () => resolve(undefined));
  });

  async function answer(request: IncomingMessage, response: ServerResponse) {
    const path = (request.url ?? "").split("?")[0];
    if (request.method === "GET" && path === "/" + mediaServiceRoutes.ready) return send(response, 200, { ready: true });
    const method = request.method === "POST" && path.startsWith("/rpc/") ? path.slice(5) : undefined;
    const header = (name: string) => { const value = request.headers[name]; return typeof value === "string" ? value : ""; };
    const timestamp = header(MEDIA_RPC.headers.timestamp), nonce = header(MEDIA_RPC.headers.nonce), signature = header(MEDIA_RPC.headers.signature);
    const unauthenticated = () => refuse(response, "unauthenticated", "This service answers the workspace it belongs to.");
    // The same answer whether the path, the headers or the signature is what was wrong: a stranger learns nothing.
    if (!method || !/^\d{1,16}$/.test(timestamp) || !/^[A-Za-z0-9_-]{16,64}$/.test(nonce) || !/^[A-Za-z0-9_-]{43}$/.test(signature)) {
      request.resume();
      return unauthenticated();
    }
    const bytes = await body(request);
    if (!bytes) return;
    const expected = createHmac("sha256", secret).update(mediaRpcSigningText({ direction: "request", method, timestamp, nonce, bodySha256: sha256(bytes) })).digest();
    if (!timingSafeEqual(expected, Buffer.from(signature, "base64url"))) return unauthenticated();
    const at = now();
    if (Math.abs(at - Number(timestamp)) > window) return unauthenticated();
    for (const [seen, until] of nonces) { if (until > at) break; nonces.delete(seen); }
    if (nonces.has(nonce)) return unauthenticated();
    nonces.set(nonce, at + 2 * window);

    const signed = { method, nonce };
    if (!service.isMethod(method)) return refuse(response, "invalid_request", "There is no such method.", signed);
    let input: unknown;
    try { input = JSON.parse(bytes.toString("utf8")); } catch { return refuse(response, "invalid_request", "The body is one JSON object.", signed); }
    try {
      send(response, 200, await service.handle(method, input), signed);
    } catch (error) {
      if (error instanceof MediaRpcError) return refuse(response, error.code, error.message, signed, error.subject);
      options.log?.(`${method} failed: ${(error as Error)?.message ?? error}`);
      refuse(response, "unavailable", "The media service could not do this.", signed);
    }
  }

  const server = createServer((request, response) => {
    answer(request, response).catch((error: unknown) => {
      options.log?.(`A request failed: ${(error as Error)?.message ?? error}`);
      if (!response.headersSent) refuse(response, "unavailable", "The media service could not do this.");
      else response.destroy();
    });
  });
  // A long poll for events is the longest request there is.
  server.requestTimeout = MEDIA_RPC.waitMs + 30_000;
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
