import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { createReadStream } from "node:fs";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import {
  RECORDER_OBJECT_METHOD, RECORDER_RPC, RECORDER_SPEECH_INPUT, RECORDER_SPEECH_METHOD, type RecorderSpeechInput, recorderRpcSigningText, recorderRpcStatus, recorderServiceRoutes, type RecorderRpcErrorCode,
} from "@open-workspace/core/recorder-service";
import { RecorderRefusal, type Recorder } from "./recorder.ts";

/*
 * The recorder's one way in, as the media service's (services/media/server.ts) with the recorder's own signing text:
 * the workspace's signed requests, a readiness check that tells nothing, and signed reads of finished objects. A
 * request without the deployment's secret ends before its body is read as anything but bytes to hash.
 */

const sha256 = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
export const signRecorderRpc = (secret: string, part: Parameters<typeof recorderRpcSigningText>[0]) =>
  createHmac("sha256", secret).update(recorderRpcSigningText(part)).digest("base64url");

export function serveRecorder(options: { recorder: Recorder; secret: string; now?: () => number; log?: (line: string) => void }) {
  const { recorder, secret, now = Date.now } = options;
  if (Buffer.byteLength(secret) < RECORDER_RPC.secretBytes) throw new Error(`The recorder's secret holds at least ${RECORDER_RPC.secretBytes} bytes.`);
  const nonces = new Map<string, number>();
  const window = RECORDER_RPC.skewSeconds * 1000;

  function send(response: ServerResponse, status: number, body: unknown, signed?: { method: string; nonce: string }) {
    const text = JSON.stringify(body), timestamp = String(now());
    response.writeHead(status, {
      "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "content-length": Buffer.byteLength(text),
      ...(signed ? { [RECORDER_RPC.headers.timestamp]: timestamp,
        [RECORDER_RPC.headers.signature]: signRecorderRpc(secret, { direction: "response", method: signed.method, timestamp, nonce: signed.nonce, bodySha256: sha256(text) }) } : {}),
    });
    response.end(text);
  }
  const refuse = (response: ServerResponse, code: RecorderRpcErrorCode, message: string, signed?: { method: string; nonce: string }) =>
    send(response, recorderRpcStatus[code], { error: { code, message } }, signed);
  const body = (request: IncomingMessage) => new Promise<Buffer | undefined>((resolve) => {
    const parts: Buffer[] = [];
    let length = 0;
    request.on("data", (chunk: Buffer) => {
      length += chunk.length;
      if (length > RECORDER_RPC.bodyBytes) { request.socket.destroy(); return resolve(undefined); }
      parts.push(chunk);
    });
    request.on("end", () => resolve(Buffer.concat(parts)));
    request.on("error", () => resolve(undefined));
    request.on("close", () => resolve(undefined));
  });
  /** The nonce of a request signed with the secret, within the time a timestamp holds and seen once; otherwise nothing. */
  function verify(request: IncomingMessage, method: string, bytes: Buffer) {
    const header = (name: string) => { const value = request.headers[name]; return typeof value === "string" ? value : ""; };
    const timestamp = header(RECORDER_RPC.headers.timestamp), nonce = header(RECORDER_RPC.headers.nonce), signature = header(RECORDER_RPC.headers.signature);
    if (!/^\d{1,16}$/.test(timestamp) || !/^[A-Za-z0-9_-]{16,64}$/.test(nonce) || !/^[A-Za-z0-9_-]{43}$/.test(signature)) return undefined;
    const expected = createHmac("sha256", secret).update(recorderRpcSigningText({ direction: "request", method, timestamp, nonce, bodySha256: sha256(bytes) })).digest();
    if (!timingSafeEqual(expected, Buffer.from(signature, "base64url"))) return undefined;
    const at = now();
    if (Math.abs(at - Number(timestamp)) > window) return undefined;
    for (const [seen, until] of nonces) { if (until > at) break; nonces.delete(seen); }
    if (nonces.has(nonce)) return undefined;
    nonces.set(nonce, at + 2 * window);
    return nonce;
  }

  async function speech(request: IncomingMessage, response: ServerResponse) {
    const metadata = request.headers[RECORDER_SPEECH_INPUT];
    const bytes = typeof metadata === "string" && metadata.length <= 4096 ? Buffer.from(metadata, "base64url") : Buffer.alloc(0);
    const method = RECORDER_SPEECH_METHOD, nonce = verify(request, method, bytes);
    if (!nonce) return refuse(response, "unauthenticated", "This recorder answers the workspace it belongs to.");
    const signed = { method, nonce };
    let input: RecorderSpeechInput;
    try { input = JSON.parse(bytes.toString()); } catch { return refuse(response, "invalid_request", "Expected a signed microphone description.", signed); }
    if (!input || ![input.workspace, input.track, input.recording].every(id => typeof id === "string" && id.length > 0 && id.length <= 256) ||
        ![input.size, input.revision, input.durationMs].every(n => Number.isSafeInteger(n) && n > 0) || !/^[0-9a-f]{64}$/.test(input.sha256) ||
        request.headers["content-length"] !== String(input.size)) return refuse(response, "invalid_request", "Expected the original microphone identity, duration, size and SHA-256.", signed);
    const abort = new AbortController();
    response.once("close", () => abort.abort());
    try {
      await recorder.prepareStored(input, request, abort.signal, async (folder, windows, signal) => {
        const manifest = Buffer.from(JSON.stringify(windows));
        if (manifest.length > RECORDER_RPC.bodyBytes) throw new RecorderRefusal("unsupported", "The prepared window manifest exceeds the recorder protocol limit.");
        const timestamp = String(now()), size = Buffer.alloc(4);
        size.writeUInt32BE(manifest.length);
        response.writeHead(200, { "content-type": "application/octet-stream", "cache-control": "no-store", [RECORDER_RPC.headers.timestamp]: timestamp,
          [RECORDER_RPC.headers.signature]: signRecorderRpc(secret, { direction: "response", method, timestamp, nonce, bodySha256: sha256(manifest) }) });
        await pipeline((async function* () {
          yield size; yield manifest;
          for (const { object } of windows.entries) yield* createReadStream(join(folder, object.name), { signal });
        })(), response, { signal });
      });
    } catch (error) {
      if (abort.signal.aborted || response.headersSent) return response.destroy();
      if (error instanceof RecorderRefusal) return refuse(response, error.code, error.message, signed);
      return refuse(response, "unavailable", "The recorder could not prepare this microphone.", signed);
    }
  }

  async function answer(request: IncomingMessage, response: ServerResponse) {
    const path = (request.url ?? "").split("?")[0];
    if (request.method === "POST" && path === "/" + recorderServiceRoutes.speech) return speech(request, response);
    const unauthenticated = () => refuse(response, "unauthenticated", "This recorder answers the workspace it belongs to.");
    if (request.method === "GET" && path === "/" + recorderServiceRoutes.ready) return send(response, 200, { ready: true });
    const object = request.method === "GET" ? /^\/objects\/([^/]+)\/([^/]+)$/.exec(path) : null;
    if (object) {
      request.resume();
      if (!verify(request, RECORDER_OBJECT_METHOD, Buffer.alloc(0))) return unauthenticated();
      const file = await recorder.objectPath(decodeURIComponent(object[1]), decodeURIComponent(object[2]));
      if (!file) return refuse(response, "not_found", "There is no such object.");
      response.writeHead(200, { "content-type": "application/octet-stream", "cache-control": "no-store" });
      createReadStream(file).on("error", () => response.destroy()).pipe(response);
      return;
    }
    const method = request.method === "POST" && path.startsWith("/rpc/") ? path.slice(5) : undefined;
    if (!method) { request.resume(); return unauthenticated(); }
    const bytes = await body(request);
    if (!bytes) return;
    const nonce = verify(request, method, bytes);
    if (!nonce) return unauthenticated();
    const signed = { method, nonce };
    if (!recorder.isMethod(method)) return refuse(response, "invalid_request", "There is no such method.", signed);
    let input: unknown;
    try { input = JSON.parse(bytes.toString("utf8")); } catch { return refuse(response, "invalid_request", "The body is one JSON object.", signed); }
    try {
      send(response, 200, await recorder.handle(method, input), signed);
    } catch (error) {
      if (error instanceof RecorderRefusal) return refuse(response, error.code, error.message, signed);
      options.log?.(`${method} failed: ${(error as Error)?.message ?? error}`);
      refuse(response, "unavailable", "The recorder could not do this.", signed);
    }
  }
  const server = createServer((request, response) => {
    answer(request, response).catch((error: unknown) => {
      options.log?.(`A request failed: ${(error as Error)?.message ?? error}`);
      if (!response.headersSent) refuse(response, "unavailable", "The recorder could not do this.");
      else response.destroy();
    });
  });
  return {
    server,
    listen: (port: number, host: string) => new Promise<number>((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, host, () => { server.off("error", reject); resolve((server.address() as { port: number }).port); });
    }),
    async close() {
      try { await recorder.close(); }
      finally {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    },
  };
}
