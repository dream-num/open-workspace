import assert from "node:assert/strict";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import type { TestContext } from "node:test";
import {
  CALL_VOICE_RPC, CALL_VOICE_STREAM_METHOD, OPUS_SILENCE, VOICE_FRAME_HEADER, callVoiceSigningText, callVoiceStatus, decodeVoiceFrame, encodeVoiceFrame, opusPacketMs, readVoiceStreamMessage, streamOpening,
  voiceStreamSigned, type CallVoiceErrorCode, type CallVoiceRpcMethod, type VoiceFormat, type VoiceStreamMessage,
} from "@open-workspace/core/call-voice-service";
import type { MediaExitTarget } from "@open-workspace/core/media-service";
import { acceptWebSocket, type WebSocketConnection } from "@open-workspace/server-core/websocket";

/*
 * A stand-in for the call voice service (MA2; docs/design/agent-host.md, section 13), beside the media service's of
 * rtc-media.testing.ts: it speaks the signed RPC and the fenced stream of platform/core/src/call-voice-service.ts as
 * services/call-voice does, and receives no packet. A test says "this participant spoke for so long" (`speak`), and
 * the stand-in sends that track's voice and frames on the stream, but only where the media service's exit sends to
 * the track's address now (`sendsTo`): a muted microphone, a paused exit or no exit at all is heard as nothing. What
 * was said is the speech stand-in's (tests/support/speech-stub.mjs): the frames carry silence.
 *
 * services/call-voice has its own tests, on UDP and SRTP and libopus.
 */

const sha256 = (text: string | Buffer) => createHash("sha256").update(text).digest("hex");
const sign = (secret: string, part: Parameters<typeof callVoiceSigningText>[0]) => createHmac("sha256", secret).update(callVoiceSigningText(part)).digest("base64url");

/** A binary message as a server sends it, whole and unmasked: the platform's WebSocket server sends text alone. */
function binary(payload: Uint8Array) {
  const head = Buffer.alloc(payload.byteLength < 126 ? 2 : 4);
  head[0] = 0x82;
  if (payload.byteLength < 126) head[1] = payload.byteLength;
  else { head[1] = 126; head.writeUInt16BE(payload.byteLength, 2); }
  return Buffer.concat([head, payload]);
}

class Refusal extends Error {
  readonly code: CallVoiceErrorCode;
  constructor(code: CallVoiceErrorCode, message: string) { super(message); this.code = code; }
}
interface Track { trackId: string; number: number; participant: string; format: VoiceFormat; target: MediaExitTarget; started: boolean; stopped?: string; sequence: number }
interface SpokenUtterance { sessionId: string; utterance: number; format: VoiceFormat; sampleRate?: number; frames: number; totalMs: number; playedMs: number; done: boolean; cleared: boolean }
interface QueuedPlay { utterance: number; format: VoiceFormat; sampleRate?: number; frames: number; pendingMs: number; totalMs: number; playedMs: number; ended: boolean; record: SpokenUtterance }
interface Session {
  sessionId: string; workspace: string; callId: string; epoch: number; fence: number; tracks: Map<string, Track>; next: number;
  stream?: WebSocketConnection; socket?: Duplex; held: boolean;
  voice: "none" | "allocated" | "ready"; voiceSource?: MediaExitTarget; voiceTarget?: MediaExitTarget;
  queue: QueuedPlay[]; byUtterance: Map<number, QueuedPlay>;
}

export interface CallVoiceStandInOptions {
  /** Whether the media service sends to this address now: the media stand-in's `sendsTo`. */
  sendsTo(target: MediaExitTarget): boolean;
  /** What the stand-in hears in: without `pcm16` it says it has no codec. */
  hears?: VoiceFormat[];
  /** What the stand-in speaks from: defaults to `hears`. */
  speaks?: VoiceFormat[];
  /** Milliseconds played per 20 ms tick (default 20 = real time). */
  paceMs?: number;
  capacity?: { sessions: number; tracks: number };
  /** The address it asks the media service to send tracks to: a loopback address unless a test says otherwise. */
  targetIp?: string;
}

export async function callVoiceStandIn(context: TestContext, secret: string, options: CallVoiceStandInOptions) {
  const sessions = new Map<string, Session>();
  const nonces = new Set<string>();
  /** Every authenticated request, in order. */
  const calls: { method: string; request: Record<string, unknown> }[] = [];
  /** Every opening of a stream, with how it was answered. */
  const openings: { sessionId: string; fence: number; answer: "taken" | "replaced" | "stale_fence" | "not_found" | "unauthenticated" }[] = [];
  let port = 50_000, refused = 0;
  const hears = options.hears ?? ["opus", "pcm16"];
  const speaks = options.speaks ?? hears;
  const paceMs = options.paceMs ?? 20;
  const capacity = options.capacity ?? { sessions: 16, tracks: 64 };
  const spoken: SpokenUtterance[] = [];
  const live = (track: Track) => !track.stopped;
  const trackCount = () => [...sessions.values()].reduce((sum, session) => sum + [...session.tracks.values()].filter(live).length, 0);
  const describe = (session: Session) => ({
    sessionId: session.sessionId, callId: session.callId, epoch: session.epoch, fence: session.fence, voice: session.voice,
    tracks: [...session.tracks.values()].map((track) => ({ trackId: track.trackId, track: track.number, participant: track.participant, format: track.format, state: track.stopped ? "stopped" : track.started ? "receiving" : "allocated", ...(track.stopped ? { reason: track.stopped } : {}) })),
  });
  const sessionOf = (request: Record<string, unknown>) => {
    const session = sessions.get(String(request.sessionId));
    if (!session) throw new Refusal("not_found", "There is no such session.");
    return session;
  };
  const say = (session: Session, message: VoiceStreamMessage) => session.stream?.open && session.stream.send(JSON.stringify(message));
  const clearQueue = (session: Session, notify: boolean) => {
    if (!session.queue.length) return { cleared: false, playedMs: 0 };
    const active = session.queue[0];
    for (const item of session.queue) item.record.cleared = true;
    session.queue = [];
    session.byUtterance.clear();
    if (notify) say(session, { type: "played", utterance: active.utterance, playedMs: Math.round(active.playedMs), done: false });
    return { cleared: true, utterance: active.utterance, playedMs: Math.round(active.playedMs) };
  };

  const methods: Record<CallVoiceRpcMethod, (request: Record<string, unknown>) => unknown> = {
    "node.describe": () => ({ protocol: 1, nodeId: "stand-in", bootId: "boot", codec: hears.includes("pcm16") ? { name: "stand-in", version: "0" } : { name: "none", version: "0" },
      hears, speaks, sessions: sessions.size, tracks: trackCount(), capacity }),
    "session.open"(request) {
      const sessionId = String(request.sessionId);
      const existing = sessions.get(sessionId);
      if (existing) return describe(existing);
      if (sessions.size >= capacity.sessions) throw new Refusal("capacity", "Full.");
      const session: Session = { sessionId, workspace: String(request.workspace), callId: String(request.callId), epoch: Number(request.epoch), fence: 0, tracks: new Map(), next: 1, held: false, voice: "none", queue: [], byUtterance: new Map() };
      sessions.set(sessionId, session);
      return describe(session);
    },
    "session.get": (request) => describe(sessionOf(request)),
    "session.close"(request) {
      const session = sessions.get(String(request.sessionId));
      if (session) { session.stream?.close(1000, "closed"); sessions.delete(session.sessionId); }
      return { closed: !!session };
    },
    "track.add"(request) {
      const session = sessionOf(request), trackId = String(request.trackId), format = request.format as VoiceFormat;
      const existing = session.tracks.get(trackId);
      if (existing && live(existing)) return { track: existing.number, target: existing.target };
      if (!hears.includes(format)) throw new Refusal("unsupported", "No codec.");
      if (trackCount() >= capacity.tracks) throw new Refusal("capacity", "Full.");
      const track: Track = { trackId, number: session.next++, participant: String(request.participant), format, target: { ip: options.targetIp ?? "127.0.0.1", port: port++ }, started: false, sequence: 0 };
      session.tracks.set(trackId, track);
      return { track: track.number, target: track.target };
    },
    "track.start"(request) {
      const track = sessionOf(request).tracks.get(String(request.trackId));
      if (!track || !live(track)) throw new Refusal("not_found", "There is no such track.");
      track.started = true;
      return { ready: true };
    },
    "track.stop"(request) {
      const track = sessionOf(request).tracks.get(String(request.trackId));
      if (!track || !live(track)) return { stopped: false };
      track.stopped = String(request.reason);
      return { stopped: true };
    },
    "voice.open"(request) {
      const session = sessionOf(request);
      if (!session.voiceSource) {
        session.voiceSource = { ip: options.targetIp ?? "127.0.0.1", port: port++ };
        session.voice = "allocated";
      }
      return {
        source: session.voiceSource,
        rtpParameters: { codecs: [{ kind: "audio", mimeType: "audio/opus", payloadType: 111, clockRate: 48000, channels: 2 }], encodings: [{ ssrc: 123456 }] },
      };
    },
    "voice.start"(request) {
      const session = sessionOf(request);
      if (session.voice === "none") throw new Refusal("not_found", "Open voice first.");
      session.voiceTarget = request.target as MediaExitTarget;
      session.voice = "ready";
      return { ready: true };
    },
    "voice.clear"(request) {
      const session = sessionOf(request);
      if (typeof request.hold === "boolean") session.held = request.hold;
      const cut = clearQueue(session, true);
      return { cleared: cut.cleared, ...(cut.utterance !== undefined ? { utterance: cut.utterance } : {}), playedMs: cut.playedMs, held: session.held };
    },
  };

  /** The nonce of a request signed with the secret and seen once; otherwise nothing. */
  function verify(request: IncomingMessage, method: string, body: string) {
    const header = (name: string) => String(request.headers[name] ?? "");
    const timestamp = header(CALL_VOICE_RPC.headers.timestamp), nonce = header(CALL_VOICE_RPC.headers.nonce), signature = header(CALL_VOICE_RPC.headers.signature);
    const expected = Buffer.from(sign(secret, { direction: "request", method, timestamp, nonce, bodySha256: sha256(body) }));
    if (!nonce || nonces.has(nonce) || Buffer.byteLength(signature) !== expected.length || !timingSafeEqual(Buffer.from(signature), expected) || Math.abs(Date.now() - Number(timestamp)) > CALL_VOICE_RPC.skewSeconds * 1000) return undefined;
    nonces.add(nonce);
    return nonce;
  }
  function answer(response: ServerResponse, status: number, body: unknown, method?: string, nonce?: string) {
    const text = JSON.stringify(body), timestamp = String(Date.now());
    response.writeHead(status, { "content-type": "application/json", ...(method && nonce ? {
      [CALL_VOICE_RPC.headers.timestamp]: timestamp, [CALL_VOICE_RPC.headers.signature]: sign(secret, { direction: "response", method, timestamp, nonce, bodySha256: sha256(text) }),
    } : {}) });
    response.end(text);
  }

  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks).toString("utf8");
    const method = (request.url ?? "").startsWith("/rpc/") ? (request.url ?? "").slice(5) as CallVoiceRpcMethod : undefined;
    const nonce = method && verify(request, method, body);
    if (!method || !nonce || !(method in methods)) { refused++; return answer(response, 401, { error: { code: "unauthenticated", message: "Not the workspace." } }); }
    const parsed = JSON.parse(body) as Record<string, unknown>;
    calls.push({ method, request: parsed });
    try { answer(response, 200, methods[method](parsed), method, nonce); }
    catch (error) {
      if (!(error instanceof Refusal)) throw error;
      answer(response, callVoiceStatus[error.code], { error: { code: error.code, message: error.message } }, method, nonce);
    }
  });
  server.on("upgrade", (request, socket, head) => {
    const url = new URL(request.url ?? "/", "http://stand-in");
    const sessionId = decodeURIComponent(/^\/sessions\/([^/]+)\/stream$/.exec(url.pathname)?.[1] ?? ""), fence = Number(url.searchParams.get("fence"));
    const refuse = (status: number, answerAs: (typeof openings)[number]["answer"]) => { openings.push({ sessionId, fence, answer: answerAs }); socket.end(`HTTP/1.1 ${status} Refused\r\nconnection: close\r\ncontent-length: 0\r\n\r\n`); };
    if (!verify(request, CALL_VOICE_STREAM_METHOD, voiceStreamSigned(sessionId, fence))) return refuse(401, "unauthenticated");
    const session = sessions.get(sessionId);
    if (!session) return refuse(404, "not_found");
    const opening = streamOpening(session.fence, fence);
    if (opening === "refuse") return refuse(409, "stale_fence");
    const websocket = acceptWebSocket(request, socket, head, { binary: true, maxMessageBytes: VOICE_FRAME_HEADER + CALL_VOICE_RPC.frameBytes });
    if (!websocket) return;
    openings.push({ sessionId, fence, answer: opening === "replace" ? "replaced" : "taken" });
    session.stream?.close(1008, "Another stream of this session was opened.");
    session.fence = fence;
    session.stream = websocket;
    session.socket = socket;
    websocket.on("message", (text) => {
      const read = readVoiceStreamMessage(text);
      if ("problem" in read) return void websocket.close(1002, read.problem);
      const message = read.message;
      if (message.type === "clear") {
        clearQueue(session, true);
      } else if (message.type === "utterance") {
        if (session.held || session.voice !== "ready") return;
        const record: SpokenUtterance = { sessionId: session.sessionId, utterance: message.utterance, format: message.format, sampleRate: message.sampleRate, frames: 0, totalMs: 0, playedMs: 0, done: false, cleared: false };
        spoken.push(record);
        const item: QueuedPlay = { utterance: message.utterance, format: message.format, sampleRate: message.sampleRate, frames: 0, pendingMs: 0, totalMs: 0, playedMs: 0, ended: false, record };
        session.queue.push(item);
        session.byUtterance.set(item.utterance, item);
      } else if (message.type === "end") {
        const item = session.byUtterance.get(message.utterance);
        if (item) item.ended = true;
      }
    });
    websocket.on("binary", (bytes: Buffer) => {
      const read = decodeVoiceFrame(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength));
      if ("problem" in read) return void websocket.close(1002, read.problem);
      if (read.frame.direction !== "say" || session.held) return;
      const item = session.byUtterance.get(read.frame.stream);
      if (!item || item.ended) return;
      const ms = read.frame.format === "opus"
        ? (opusPacketMs(read.frame.payload) ?? 20)
        : Math.max(20, Math.round((read.frame.payload.byteLength / 2 / (item.sampleRate ?? 24_000)) * 1000));
      item.frames++;
      item.pendingMs += ms;
      item.totalMs += ms;
      item.record.frames = item.frames;
      item.record.totalMs = item.totalMs;
    });
    websocket.on("close", () => { if (session.stream === websocket) { session.stream = undefined; clearQueue(session, false); } });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const pings = setInterval(() => { for (const session of sessions.values()) say(session, { type: "ping" }); }, 500);
  const pacer = setInterval(() => {
    for (const session of sessions.values()) {
      if (session.held || session.voice !== "ready" || !session.queue.length) continue;
      const current = session.queue[0];
      if (current.pendingMs > 0) {
        const step = Math.min(current.pendingMs, paceMs);
        current.pendingMs -= step;
        current.playedMs += step;
        current.record.playedMs = current.playedMs;
      }
      if (current.pendingMs <= 0 && current.ended) {
        session.queue.shift();
        session.byUtterance.delete(current.utterance);
        current.record.done = true;
        say(session, { type: "played", utterance: current.utterance, playedMs: Math.round(current.playedMs), done: true });
      }
    }
  }, 20);
  pacer.unref();
  context.after(async () => {
    clearInterval(pings);
    clearInterval(pacer);
    for (const session of sessions.values()) session.stream?.terminate();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  /** The tracks of a participant that are heard now: started, not stopped, in a session with a stream, and sent to by an exit. */
  const heardTracks = (participant: string) => [...sessions.values()].flatMap((session) => session.stream?.open
    ? [...session.tracks.values()].filter((track) => track.participant === participant && track.started && live(track) && options.sendsTo(track.target)).map((track) => ({ session, track }))
    : []);

  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    calls,
    openings,
    refused: () => refused,
    sessions: () => [...sessions.values()].map(describe),
    /** Every utterance the agent sent to this stand-in to speak, in order. */
    spoken: () => spoken.map((entry) => ({ ...entry })),
    /** Whether the participant's microphone would be heard now. */
    hears: (participant: string) => heardTracks(participant).length > 0,
    /** Marks a participant's voice as active (speaking: true) on their heard tracks, without ending it yet. */
    voiceStart(participant: string) {
      const found = heardTracks(participant);
      for (const { session, track } of found) {
        say(session, { type: "voice", track: track.number, speaking: true, atMs: track.sequence * 20 });
      }
      return found.length;
    },
    /** Marks a participant's voice as stopped (speaking: false) on their heard tracks. */
    voiceStop(participant: string) {
      const found = heardTracks(participant);
      for (const { session, track } of found) {
        say(session, { type: "voice", track: track.number, speaking: false, atMs: track.sequence * 20 });
      }
      return found.length;
    },
    /**
     * The participant speaks for `ms`: on each of their tracks heard now, the voice starts, frames of 20 ms come, and
     * the voice ends. Answers how many tracks it was sent on: 0 for a muted microphone or one nobody hears.
     */
    speak(participant: string, ms: number) {
      const found = heardTracks(participant);
      for (const { session, track } of found) {
        const start = track.sequence * 20;
        say(session, { type: "voice", track: track.number, speaking: true, atMs: start });
        for (let at = 0; at < ms; at += 20) {
          const payload = track.format === "opus" ? new Uint8Array(OPUS_SILENCE) : new Uint8Array(640);
          session.socket!.write(binary(encodeVoiceFrame({ direction: "heard", format: track.format, stream: track.number, sequence: track.sequence, timestamp: track.sequence * 960, level: 30, voice: true, payload })));
          track.sequence++;
        }
        say(session, { type: "voice", track: track.number, speaking: false, atMs: track.sequence * 20 });
      }
      return found.length;
    },
    /** Ends every stream at once, as a service that went away. */
    drop() { for (const session of sessions.values()) session.stream?.terminate(); },
    assertQuiet(message: string) { assert.equal(sessions.size, 0, `${message}: ${JSON.stringify([...sessions.values()].map(describe))}`); },
  };
}
