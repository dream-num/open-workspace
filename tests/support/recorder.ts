import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

/*
 * A stand-in for the recorder service (R5; platform/core/src/recorder-service.ts), started as a process of its own by
 * the API's tests and the browser tests, as services/recorder or any recorder would be. It speaks the protocol with
 * the same signatures and the same answers, receives nothing and writes no media: each track "records" one segment
 * from when it was started to when it stopped, and its files are a few bytes named after the track. What a test needs
 * and a real recorder must never do is under `/test/`, unsigned, on the loopback address only:
 *
 * - `POST /test/fault` `{ "fault": "mux-fail" | "lose-segment" | "no-media" | "bad-digest" | "bad-joined-digest" | "foreign-address" | "slow-finalize" | "interrupt" }`
 *   makes what follows go wrong that way, until `POST /test/fault` `{}`: muxing fails with every segment valid; a
 *   track's second segment is cut off; nothing valid; a file's bytes differ from its manifest; tracks are answered at
 *   an address no deployment allows; finalizing answers `running` twice first; every track reports a segment cut
 *   short. `POST /test/forget` forgets every session, as a recorder that restarted.
 * - `GET /test/sessions` answers what it holds, with the RTP parameters and whether SRTP keys came, for assertions.
 *
 * Run: `WORKSPACE_RECORDING_SECRET=… node --experimental-strip-types tests/support/recorder.ts`; it prints its port.
 */

const secret = process.env.WORKSPACE_RECORDING_SECRET ?? "";
if (Buffer.byteLength(secret) < 32) { console.error("Set WORKSPACE_RECORDING_SECRET to at least 32 bytes."); process.exit(1); }
const headers = { timestamp: "x-workspace-recorder-timestamp", nonce: "x-workspace-recorder-nonce", signature: "x-workspace-recorder-signature" };
const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
const signing = (direction: string, method: string, timestamp: string, nonce: string, body: string | Buffer) =>
  ["open-workspace-recorder-rpc-v1", direction, method, timestamp, nonce, sha256(body)].join("\n");
const sign = (text: string) => createHmac("sha256", secret).update(text).digest();

type Fault = "retained-windows" | "segmented-gap" | "mux-fail" | "lose-segment" | "no-media" | "bad-digest" | "bad-joined-digest" | "foreign-address" | "slow-finalize" | "interrupt" | "status-unavailable" | "forget";
interface Track { trackId: string; prepareSpeech?: boolean; kind: "audio" | "video"; state: "allocated" | "ready" | "receiving" | "stopped" | "failed"; port: number; firstPacketMs?: number; endMs?: number; rtpParameters?: unknown; srtp: boolean; interrupted: number }
interface Session { recordingId: string; workspace: string; mode: string; quality?: string; openedAt: number; state: "open" | "stopped" | "finalizing" | "finalized"; stoppedMs?: number; tracks: Map<string, Track>; finalizeAsked: number; missedHeartbeats?: number; objects: Map<string, Buffer> }

// A speech consumer needs a real encoded object; the protocol-only fixtures keep their per-track bytes.
const sample = process.argv.includes("--opus-sample") ? readFileSync(new URL("./silent-microphone.ogg", import.meta.url)) : undefined;
let fault: Fault | undefined;
const sessions = new Map<string, Session>();
const nonces = new Set<string>();
let port = 52000;
const elapsed = (session: Session) => Date.now() - session.openedAt;
const view = (session: Session) => ({ recordingId: session.recordingId, state: session.state, elapsedMs: session.stoppedMs ?? elapsed(session),
  tracks: [...session.tracks.values()].map((track) => ({ trackId: track.trackId, kind: track.kind, state: track.state, ...(track.firstPacketMs !== undefined ? { firstPacketMs: track.firstPacketMs } : {}),
    segments: track.state === "allocated" ? 0 : 1 + track.interrupted, interrupted: track.interrupted })) });
class Refusal extends Error { code: string; constructor(code: string, message: string) { super(message); this.code = code; } }
const sessionOf = (id: unknown) => { const session = sessions.get(String(id)); if (!session) throw new Refusal("not_found", "There is no such session."); return session; };
const trackOf = (session: Session, id: unknown) => { const track = session.tracks.get(String(id)); if (!track) throw new Refusal("not_found", "There is no such track."); return track; };

function finish(session: Session) {
  const stopped = fault === "segmented-gap" ? 2_400_120 : session.stoppedMs ?? elapsed(session);
  const object = (name: string, kind: "audio" | "video", durationMs: number) => {
    const bytes = kind === "audio" && sample ? sample : Buffer.from(`${kind === "audio" ? "OggS" : "\x1aE\xdf\xa3"} ${session.recordingId} ${name} `.repeat(8));
    session.objects.set(name, bytes);
    return { name, mediaType: kind === "audio" ? "audio/ogg" : "video/webm", size: bytes.length, sha256: fault === "bad-digest" ? sha256("something else") : sha256(bytes), durationMs, playable: true };
  };
  return {
    recordingId: session.recordingId, stoppedMs: stopped,
    tracks: [...session.tracks.values()].filter((track) => track.firstPacketMs !== undefined).map((track) => {
      const start = track.firstPacketMs!, end = sample && track.kind === "audio" ? start + 120 : track.endMs ?? stopped, middle = Math.round((start + end) / 2);
      const extension = track.kind === "audio" ? "ogg" : "webm";
      const codec = track.kind === "audio" ? { mimeType: "audio/opus", clockRate: 48000, channels: 2 } : { mimeType: "video/VP8", clockRate: 90000 };
      if (fault === "retained-windows" && track.prepareSpeech) {
        const length = 1_805_000, name = track.trackId + ".ogg";
        const entries = [0, 570_000, 1_140_000, 1_710_000].map((startMs, index) => {
          const file = object(track.trackId + ".speech." + index + ".flac", track.kind, Math.min(600_000, length - startMs));
          return { startMs, object: { ...file, mediaType: "audio/flac" } };
        });
        return { trackId: track.trackId, kind: track.kind, firstPacketMs: start, codec,
          segments: [{ index: 0, startMs: start, endMs: start + length, state: "valid" }],
          output: object(name, track.kind, length), speechWindows: { durationMs: length, entries } };
      }
      if (fault === "segmented-gap") {
        const ms = 120;
        return { trackId: track.trackId, kind: track.kind, codec, firstPacketMs: start, segments: [
          { index: 0, startMs: start, endMs: start + ms, state: "valid", object: object(track.trackId + ".0.ogg", track.kind, ms) },
          { index: 1, startMs: start + ms, endMs: 2_400_000, state: "interrupted", reason: "The microphone was unavailable." },
          { index: 2, startMs: 2_400_000, endMs: stopped, state: "valid", object: object(track.trackId + ".2.ogg", track.kind, ms) },
        ], output: object(track.trackId + ".ogg", track.kind, 2 * ms) };
      }
      if (fault === "no-media") return { trackId: track.trackId, kind: track.kind, codec, firstPacketMs: start, segments: [{ index: 0, startMs: start, endMs: end, state: "invalid", reason: "Nothing in it plays." }] };
      const segments = fault === "lose-segment"
        ? [{ index: 0, startMs: start, endMs: middle, state: "valid", object: object(`${track.trackId}.0.${extension}`, track.kind, middle - start) },
          { index: 1, startMs: middle, endMs: end, state: "interrupted", reason: "Its input stopped." }]
        : [{ index: 0, startMs: start, endMs: end, state: "valid", object: object(`${track.trackId}.0.${extension}`, track.kind, end - start) }];
      if (fault === "mux-fail") return { trackId: track.trackId, kind: track.kind, codec, firstPacketMs: start, segments, muxError: "FFmpeg could not join the segments." };
      const output = object(`${track.trackId}.${extension}`, track.kind, end - start);
      if (fault === "bad-joined-digest") output.sha256 = sha256("a damaged joined file");
      return { trackId: track.trackId, kind: track.kind, codec, firstPacketMs: start, segments, output };
    }),
  };
}

const methods: Record<string, (request: Record<string, unknown>) => unknown> = {
  "node.describe": () => ({ protocol: 1, nodeId: "recorder-stand-in", bootId: "stand-in", engine: { name: "stand-in", version: "0" }, segmentSeconds: 600,
    formats: [{ kind: "audio", codec: "audio/opus", mediaType: "audio/ogg" }, { kind: "video", codec: "video/VP8", mediaType: "video/webm" }],
    sessions: sessions.size, tracks: [...sessions.values()].reduce((sum, session) => sum + session.tracks.size, 0), capacity: { sessions: 16, tracks: 256 } }),
  "session.open": (request) => {
    const id = String(request.recordingId);
    if (!sessions.has(id)) sessions.set(id, { recordingId: id, workspace: String(request.workspace), mode: String(request.mode), ...(typeof request.quality === "string" ? { quality: request.quality } : {}), openedAt: Date.now(), state: "open", tracks: new Map(), finalizeAsked: 0, objects: new Map() });
    return view(sessions.get(id)!);
  },
  "track.add": (request) => {
    if (typeof request.operationId !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(request.operationId)) {
      throw new Refusal("invalid_request", "The recorder requires a 1–64 character operation identifier.");
    }
    const session = sessionOf(request.recordingId);
    if (session.state !== "open") throw new Refusal("conflict", "This session stopped.");
    const id = String(request.trackId);
    if (!session.tracks.has(id)) session.tracks.set(id, { trackId: id, prepareSpeech: request.prepareSpeech === true, kind: request.kind === "video" ? "video" : "audio", state: "allocated", port: (port += 2), srtp: false, interrupted: 0 });
    const track = session.tracks.get(id)!;
    return { target: { ip: fault === "foreign-address" ? "203.0.113.9" : "127.0.0.1", port: track.port, rtcpPort: track.port + 1 } };
  },
  "track.start": (request) => {
    const session = sessionOf(request.recordingId), track = trackOf(session, request.trackId);
    track.rtpParameters = request.rtpParameters;
    track.srtp = !!request.srtp;
    if (track.state === "allocated") { track.state = "receiving"; track.firstPacketMs = elapsed(session); }
    return { ready: true };
  },
  "track.stop": (request) => {
    const session = sessionOf(request.recordingId), track = trackOf(session, request.trackId);
    if (track.state === "receiving") { track.state = "stopped"; track.endMs = elapsed(session); }
    return { stopped: true };
  },
  "session.get": (request) => {
    const session = sessionOf(request.recordingId);
    if (fault === "status-unavailable") {
      session.missedHeartbeats = (session.missedHeartbeats ?? 0) + 1;
      throw new Refusal("unavailable", "The recorder cannot answer its status.");
    }
    if (fault === "interrupt") for (const track of session.tracks.values()) if (track.state === "receiving" && !track.interrupted) track.interrupted = 1;
    return view(session);
  },
  "session.stop": (request) => {
    const session = sessionOf(request.recordingId);
    if (session.state === "open") {
      session.stoppedMs = elapsed(session);
      session.state = "stopped";
      for (const track of session.tracks.values()) if (track.state === "receiving") { track.state = "stopped"; track.endMs = session.stoppedMs; }
    }
    return view(session);
  },
  "session.finalize": (request) => {
    const session = sessionOf(request.recordingId);
    session.state = "finalizing";
    if (fault === "slow-finalize" && session.finalizeAsked++ < 2) return { state: "running", progress: session.finalizeAsked / 3 };
    session.state = "finalized";
    return { state: "done", manifest: finish(session) };
  },
  "session.discard": (request) => ({ discarded: sessions.delete(String(request.recordingId)) }),
};

function answer(response: ServerResponse, status: number, body: unknown, signed?: { method: string; nonce: string }) {
  const text = JSON.stringify(body), timestamp = String(Date.now());
  response.writeHead(status, { "content-type": "application/json", ...(signed ? {
    [headers.timestamp]: timestamp, [headers.signature]: sign(signing("response", signed.method, timestamp, signed.nonce, text)).toString("base64url"),
  } : {}) });
  response.end(text);
}
function verified(request: IncomingMessage, method: string, body: Buffer) {
  const header = (name: string) => String(request.headers[name] ?? "");
  const timestamp = header(headers.timestamp), nonce = header(headers.nonce), given = Buffer.from(header(headers.signature), "base64url");
  const expected = sign(signing("request", method, timestamp, nonce, body));
  if (given.length !== expected.length || !timingSafeEqual(given, expected) || Math.abs(Date.now() - Number(timestamp)) > 60_000 || nonces.has(nonce)) return undefined;
  nonces.add(nonce);
  return nonce;
}

const server = createServer(async (request, response) => {
  const parts: Buffer[] = [];
  for await (const chunk of request) parts.push(chunk as Buffer);
  const body = Buffer.concat(parts), url = request.url ?? "";
  if (url === "/health/ready") return answer(response, 200, { ready: true });
  if (url.startsWith("/test/")) {
    if (url === "/test/fault") { fault = (JSON.parse(body.toString() || "{}") as { fault?: Fault }).fault; return answer(response, 200, { fault: fault ?? null }); }
    if (url === "/test/forget") { sessions.clear(); return answer(response, 200, { forgotten: true }); }
    if (url === "/test/sessions") return answer(response, 200, [...sessions.values()].map((session) => ({ ...view(session), ...(session.quality ? { quality: session.quality } : {}), missedHeartbeats: session.missedHeartbeats,
      tracks: [...session.tracks.values()].map(({ trackId, state, rtpParameters, srtp, port: at }) => ({ trackId, state, rtpParameters, srtp, port: at })) })));
    return answer(response, 404, {});
  }
  const object = /^\/objects\/([^/]+)\/([^/]+)$/.exec(url);
  if (object && request.method === "GET") {
    if (!verified(request, "object.read", Buffer.alloc(0))) return answer(response, 401, { error: { code: "unauthenticated", message: "Not the workspace." } });
    const bytes = sessions.get(decodeURIComponent(object[1]))?.objects.get(decodeURIComponent(object[2]));
    if (!bytes) return answer(response, 404, { error: { code: "not_found", message: "No such object." } });
    response.writeHead(200, { "content-type": "application/octet-stream", "content-length": bytes.length });
    return response.end(bytes);
  }
  const method = url.replace(/^\/rpc\//, "");
  const nonce = verified(request, method, body);
  if (!nonce) return answer(response, 401, { error: { code: "unauthenticated", message: "This recorder answers the workspace it belongs to." } });
  try {
    if (!methods[method]) throw new Refusal("invalid_request", "There is no such method.");
    answer(response, 200, methods[method](JSON.parse(body.toString("utf8") || "{}")), { method, nonce });
  } catch (error) {
    if (!(error instanceof Refusal)) throw error;
    answer(response, error.code === "not_found" ? 404 : error.code === "conflict" ? 409 : 400, { error: { code: error.code, message: error.message } }, { method, nonce });
  }
});
server.listen(Number(process.env.PORT ?? 0), "127.0.0.1", () => console.log(`The recorder stand-in listens on port ${(server.address() as AddressInfo).port}.`));
for (const signal of ["SIGTERM", "SIGINT"] as const) process.once(signal, () => server.close(() => process.exit(0)));
