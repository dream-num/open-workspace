import { createSocket, type Socket } from "node:dgram";
import { randomBytes, randomInt, randomUUID } from "node:crypto";
import { isIP } from "node:net";
import {
  CALL_VOICE_RPC, callVoiceRpcMethods, decodeVoiceFrame, encodeVoiceFrame, opusPacketMs, readVoiceStreamMessage, streamOpening, voiceFormats, VOICE_PCM,
  type CallVoiceErrorCode, type CallVoiceNode, type CallVoiceRpc, type CallVoiceRpcMethod, type CallVoiceSession, type CallVoiceTrack, type VoiceFormat, type VoiceFrame, type VoiceStreamMessage,
} from "@open-workspace/core/call-voice-service";
import { loopbackAddress, mediaSrtpSuites, type MediaExitTarget, type MediaSrtpParameters } from "@open-workspace/core/media-service";
import type { VoiceCodec, VoiceDecoder, VoiceEncoder } from "./codec.ts";
import { reorderBuffer } from "./jitter.ts";
import { AUDIO_LEVEL_URI, OPUS_CLOCK, audioLevel, isRtcp, pcmLevel, readRtp, sequenceExtender, writeRtp, type RtpPacket } from "./rtp.ts";
import { SrtpKeyError, srtpContext, type SrtpContext } from "./srtp.ts";
import { closeCodes, type StreamHandlers, type StreamSocket } from "./websocket.ts";

/*
 * The call voice service's sessions (MA2; docs/design/agent-host.md, sections 2 to 4, and the protocol in
 * platform/core/src/call-voice-service.ts): what the workspace asked to hear, and the one stream it is sent on.
 *
 * - A track is one microphone: a UDP port a media service's exit sends to, opened with SRTP where the exit is on
 *   another host. Its packets are put in order (jitter.ts), read for the level their sender wrote (RFC 6464), and
 *   sent on as they are or decoded to PCM, only while there is voice: with a little before the voice started, so
 *   that a word keeps its beginning, and a little after it, so that a breath does not end it.
 * - A track sent as Opus is never decoded, so its voice is known from the sender's level alone. One that carries
 *   none ends as `no_level`, and the workspace asks for PCM, whose level is measured here.
 * - Audio is in memory for as long as it takes to pass: the reordering buffer, the moment before a voice. Nothing is
 *   written anywhere, and what no stream takes is dropped.
 * - One stream per session, the one opened with the highest fence (`streamOpening`). Each side pings; a stream on
 *   which nothing came for `streamIdleSeconds` is ended here.
 * - The voice, how the agent speaks (MA3): `voice.open` allocates a UDP socket, `voice.start` binds the media
 *   service's entry target (with SRTP off loopback), stream `utterance`/`say`/`end` frames pace Opus RTP packets
 *   at their frame durations, and `clear` or `voice.clear` (with optional `hold`) drops queued audio immediately.
 */

export class CallVoiceRefusal extends Error {
  readonly code: CallVoiceErrorCode;
  constructor(code: CallVoiceErrorCode, message: string) { super(message); this.code = code; }
}
const invalid = (message: string) => new CallVoiceRefusal("invalid_request", message);
const ID = /^[A-Za-z0-9_-]{1,64}$/;
const idOf = (value: unknown, name: string) => { if (typeof value !== "string" || !ID.test(value)) throw invalid(`${name} is an id of letters, digits, _ and -.`); return value; };
const textOf = (value: unknown, name: string, most = 128) => { if (typeof value !== "string" || !value || value.length > most) throw invalid(`${name} is a text of at most ${most} characters.`); return value; };
const wholeOf = (value: unknown, name: string) => { if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw invalid(`${name} is a whole number.`); return value; };
const recordOf = (value: unknown, name: string) => { if (typeof value !== "object" || value === null || Array.isArray(value)) throw invalid(`${name} is an object.`); return value as Record<string, unknown>; };

export interface CallVoiceOptions {
  /** What decodes Opus. Without one the service passes Opus through and offers nothing else. */
  codec?: VoiceCodec;
  nodeId: string;
  /** The address tracks are received at, as the media service is told to send to it. */
  receiveIp: string;
  /** The address the ports are bound on, where it is not the one others reach: behind a mapped address. */
  listenIp?: string;
  /** The UDP ports tracks are received on: `[first, last]`, one a track. */
  ports: [number, number];
  capacity: { sessions: number; tracks: number };
  /** The level, in -dBov, at which a packet counts as voice: 0 is the loudest, 127 silence. */
  voiceLevel?: number;
  /** How long after its last voiced packet a track still counts as speaking, in milliseconds. */
  hangoverMs?: number;
  /** After how long without a stream and without a request a session is closed, in seconds. */
  sessionIdleSeconds?: number;
  now?(): number;
  log?(line: string): void;
}

/** What is kept of the moment before a voice, in packets, the voiced one among them: 100 ms before it at the usual 20 ms. */
const PREROLL_PACKETS = 6;
/** After how many packets without a level a track that declared one is given up as `no_level`: a second of audio. */
const NO_LEVEL_PACKETS = 50;
/** After how many packets in a row that do not decode a track is given up. */
const DECODE_FAILURES = 25;
/** How many ended tracks a session still lists. */
const ENDED_TRACKS = 64;
/** How much may wait on a stream before frames are dropped for a reader that does not keep up, in bytes. */
const STREAM_BACKLOG_BYTES = 1024 * 1024;
/** Bounded caps on outbound agent voice queues per session (MA3). */
const MAX_VOICE_UTTERANCES = 32;
const MAX_VOICE_PACKETS = 15_000;
const MAX_VOICE_QUEUE_BYTES = STREAM_BACKLOG_BYTES;
const MAX_VOICE_PCM_BUFFER_BYTES = 64 * 1024;
const TICK_MS = 20;

interface Heard { packet: RtpPacket; level?: number; voiced: boolean; pcm?: Uint8Array }
interface Track {
  trackId: string; number: number; participant: string; format: VoiceFormat; state: CallVoiceTrack["state"]; reason?: string;
  port: number; socket?: Socket;
  started?: { payloadType: number; ssrc: number; levelId?: number; srtp?: SrtpContext };
  source?: string;
  extender: ReturnType<typeof sequenceExtender>; buffer: ReturnType<typeof reorderBuffer<RtpPacket>>; decoder?: VoiceDecoder;
  firstTimestamp?: number; frames: number; withoutLevel: number; undecoded: number;
  speaking: boolean; lastVoiceMs: number; lastPacketAt: number; mediaMs: number; preroll: Heard[];
}
interface QueuedUtterance {
  number: number;
  format: VoiceFormat;
  sampleRate?: number;
  encoder?: VoiceEncoder;
  pcmBuffer: Uint8Array;
  packets: { payload: Uint8Array; durationMs: number }[];
  ended: boolean;
  playedMs: number;
  nextSendAt?: number;
}
interface VoiceOutput {
  state: "allocated" | "ready";
  port: number;
  socket: Socket;
  ssrc: number;
  payloadType: number;
  sequence: number;
  timestamp: number;
  sendSrtp?: MediaSrtpParameters;
  srtp?: SrtpContext;
  target?: MediaExitTarget;
  queue: QueuedUtterance[];
  byNumber: Map<number, QueuedUtterance>;
  queuedBytes: number;
}
interface Stream { socket: StreamSocket; fence: number; lastReceivedAt: number; lastSentAt: number; dropped: number }
interface Session {
  sessionId: string; workspace: string; callId: string; epoch: number; fence: number; held: boolean;
  tracks: Map<string, Track>; nextTrack: number; voice?: VoiceOutput; stream?: Stream; notices: VoiceStreamMessage[]; touchedAt: number;
}

export type CallVoiceService = ReturnType<typeof createCallVoice>;

export function createCallVoice(options: CallVoiceOptions) {
  const now = options.now ?? Date.now;
  const log = options.log ?? (() => undefined);
  const bootId = randomUUID();
  const voiceLevel = options.voiceLevel ?? 50, hangoverMs = options.hangoverMs ?? 200, sessionIdleMs = (options.sessionIdleSeconds ?? 60) * 1000;
  const listenIp = options.listenIp ?? options.receiveIp;
  if (!isIP(options.receiveIp) || !isIP(listenIp)) throw new Error("The call voice service receives at an IP address.");
  // Packets in the clear are taken only where nothing off this host can send them: both addresses on the loopback.
  if (loopbackAddress(options.receiveIp) && !loopbackAddress(listenIp)) {
    throw new Error("The call voice service binds an address others can reach but is reached at a loopback address: set the receiving address to the one the media service sends to.");
  }
  const onlyLoopback = loopbackAddress(options.receiveIp) && loopbackAddress(listenIp);
  const hears: VoiceFormat[] = options.codec ? [...voiceFormats] : ["opus"];
  const speaks: VoiceFormat[] = options.codec?.encoder ? [...voiceFormats] : ["opus"];
  const sessions = new Map<string, Session>();
  const ports = new Set<number>();
  let closed = false;

  const live = (track: Track) => track.state !== "stopped" && track.state !== "failed";
  const liveTracks = () => [...sessions.values()].reduce((count, session) => count + [...session.tracks.values()].filter(live).length, 0);
  const describe = (session: Session): CallVoiceSession => ({
    sessionId: session.sessionId, callId: session.callId, epoch: session.epoch, fence: session.fence, voice: session.voice?.state ?? "none",
    tracks: [...session.tracks.values()].map((track) => ({
      trackId: track.trackId, track: track.number, participant: track.participant, format: track.format, state: track.state, ...(track.reason ? { reason: track.reason } : {}),
    })),
  });
  function sessionOf(value: unknown): Session {
    const session = sessions.get(idOf(value, "sessionId"));
    if (!session) throw new CallVoiceRefusal("not_found", "There is no such session.");
    session.touchedAt = now();
    return session;
  }
  function trackOf(session: Session, value: unknown): Track {
    const track = session.tracks.get(idOf(value, "trackId"));
    if (!track) throw new CallVoiceRefusal("not_found", "There is no such track.");
    return track;
  }

  /* The stream. */

  function sendText(session: Session, message: VoiceStreamMessage) {
    const stream = session.stream;
    if (!stream?.socket.open) return false;
    stream.socket.sendText(JSON.stringify(message));
    stream.lastSentAt = now();
    return true;
  }
  /** What a track did on its own is told on the stream, or kept for the next one: a holder that takes over learns it. */
  function notice(session: Session, message: VoiceStreamMessage) {
    if (!sendText(session, message) && session.notices.push(message) > 256) session.notices.shift();
  }
  function sendFrame(session: Session, frame: VoiceFrame) {
    const stream = session.stream;
    if (!stream?.socket.open) return;
    // A holder that does not read is not waited for: the room's audio is not kept for it.
    if (stream.socket.buffered > STREAM_BACKLOG_BYTES) { stream.dropped++; return; }
    stream.socket.sendBinary(encodeVoiceFrame(frame));
    stream.lastSentAt = now();
  }
  /** Says what a stream that ended did not get, whichever side ended it. */
  function ended(session: Session, stream: Stream) {
    if (stream.dropped) log(`A stream of session ${session.sessionId} was sent ${stream.dropped} frames fewer than were heard: its reader did not keep up.`);
    stream.dropped = 0;
  }
  /** Drops what the session's voice is playing and has queued, answering what was cut. */
  function clearVoice(session: Session, notify: boolean): { cleared: boolean; utterance?: number; playedMs: number } {
    const voice = session.voice;
    if (!voice || !voice.queue.length) return { cleared: false, playedMs: 0 };
    const active = voice.queue[0];
    voice.queue = [];
    voice.byNumber.clear();
    voice.queuedBytes = 0;
    if (notify) notice(session, { type: "played", utterance: active.number, playedMs: Math.round(active.playedMs), done: false });
    return { cleared: true, utterance: active.number, playedMs: Math.round(active.playedMs) };
  }

  function endStream(session: Session, code: number, reason: string) {
    const stream = session.stream;
    if (!stream) return;
    session.stream = undefined;
    // A stream that ends or goes silent drops what the voice was playing at once (AGH-302).
    clearVoice(session, false);
    ended(session, stream);
    stream.socket.close(code, reason);
  }

  /* A track's audio. */

  function endTrack(session: Session, track: Track, state: "stopped" | "failed", reason: string, tell: boolean) {
    if (!live(track)) return false;
    if (track.speaking) endVoice(session, track);
    track.state = state;
    track.reason = reason;
    track.socket?.close();
    track.socket = undefined;
    ports.delete(track.port);
    track.preroll = [];
    track.decoder = undefined;
    track.started = undefined;
    if (tell) notice(session, { type: "track.closed", track: track.number, reason });
    const ended = [...session.tracks.values()].filter((other) => !live(other));
    for (const old of ended.slice(0, Math.max(0, ended.length - ENDED_TRACKS))) session.tracks.delete(old.trackId);
    return true;
  }
  function endVoice(session: Session, track: Track) {
    track.speaking = false;
    track.preroll = [];
    notice(session, { type: "voice", track: track.number, speaking: false, atMs: Math.round(track.lastVoiceMs) });
  }
  function frameOf(track: Track, heard: Heard): VoiceFrame {
    return {
      direction: "heard", format: track.format, stream: track.number, sequence: track.frames++ >>> 0, timestamp: (heard.packet.timestamp - track.firstTimestamp!) >>> 0,
      ...(heard.level === undefined ? {} : { level: heard.level }), voice: heard.voiced, payload: heard.pcm ?? heard.packet.payload,
    };
  }

  /** One packet, in its order: its level, whether its track speaks now, and what of it is sent on. */
  function hear(session: Session, track: Track, packet: RtpPacket) {
    const started = track.started;
    if (!started || !live(track)) return;
    const durationMs = opusPacketMs(packet.payload);
    if (durationMs === undefined) return;
    track.firstTimestamp ??= packet.timestamp;
    track.mediaMs = ((packet.timestamp - track.firstTimestamp) >>> 0) / (OPUS_CLOCK / 1000);
    const sent = audioLevel(packet, started.levelId);
    const heard: Heard = { packet, level: sent?.level, voiced: false };

    if (!sent && track.format === "opus") {
      // Passed through, nothing here decodes it, so nothing here can tell voice from silence.
      if (started.levelId === undefined || ++track.withoutLevel >= NO_LEVEL_PACKETS) return void endTrack(session, track, "failed", "no_level", true);
      return;
    }
    if (sent) track.withoutLevel = 0;
    // With the sender's level only what may be sent is decoded; without it every packet is, to measure it.
    const decode = () => {
      if (track.format !== "pcm16" || heard.pcm) return true;
      try {
        heard.pcm = track.decoder!.decode(packet.payload);
        track.undecoded = 0;
        return true;
      } catch {
        if (++track.undecoded >= DECODE_FAILURES) endTrack(session, track, "failed", "decode_failed", true);
        return false;
      }
    };
    if (!sent) {
      if (!decode()) return;
      heard.level = pcmLevel(heard.pcm!);
    }
    heard.voiced = heard.level! <= voiceLevel;

    if (heard.voiced) track.lastVoiceMs = track.mediaMs + durationMs;
    if (!track.speaking) {
      track.preroll.push(heard);
      if (track.preroll.length > PREROLL_PACKETS) track.preroll.shift();
      if (!heard.voiced) return;
      track.speaking = true;
      notice(session, { type: "voice", track: track.number, speaking: true, atMs: Math.round(track.mediaMs) });
      const before = track.preroll;
      track.preroll = [];
      for (const earlier of before) {
        if (track.format === "pcm16" && !earlier.pcm) {
          try { earlier.pcm = track.decoder!.decode(earlier.packet.payload); } catch { continue; }
        }
        sendFrame(session, frameOf(track, earlier));
      }
      return;
    }
    if (track.mediaMs - track.lastVoiceMs >= hangoverMs) {
      endVoice(session, track);
      track.preroll.push(heard);
      return;
    }
    if (decode()) sendFrame(session, frameOf(track, heard));
  }

  /** One datagram on a track's port. */
  function receive(session: Session, track: Track, datagram: Buffer, from: string) {
    const started = track.started;
    if (!started || !live(track) || isRtcp(datagram)) return;
    // The first sender whose packet is taken is the exit; what comes from elsewhere afterwards is not it.
    if (track.source !== undefined && track.source !== from) return;
    // The source number is in the clear, also under SRTP: another source's packet is not even opened.
    if (datagram.byteLength < 12 || datagram.readUInt32BE(8) !== started.ssrc) return;
    const opened = started.srtp ? started.srtp.unprotect(datagram) : datagram;
    const packet = opened && readRtp(opened);
    if (!packet || packet.payloadType !== started.payloadType || packet.ssrc !== started.ssrc || !packet.payload.byteLength) return;
    // No Opus packet is this long: one that is would not fit a frame of the stream.
    if (packet.payload.byteLength > CALL_VOICE_RPC.frameBytes) return;
    const sequence = track.extender.of(packet.sequence);
    if (sequence < 0) return;
    track.extender.seen(sequence);
    track.source ??= from;
    track.lastPacketAt = now();
    if (track.state === "ready") track.state = "receiving";
    // Node hands each datagram its own buffer, so a view on it may wait in the reordering buffer.
    for (const ordered of track.buffer.push(sequence, packet, track.lastPacketAt)) hear(session, track, ordered);
  }

  /** Allocates and binds one free UDP socket from `options.ports`. */
  async function allocateSocket(): Promise<{ socket: Socket; port: number }> {
    const [first, last] = options.ports, span = last - first + 1;
    const offset = Math.floor(Math.random() * span);
    for (let attempt = 0; attempt < span; attempt++) {
      const port = first + (offset + attempt) % span;
      if (ports.has(port)) continue;
      ports.add(port);
      const socket = createSocket(isIP(listenIp) === 6 ? "udp6" : "udp4");
      try {
        await new Promise<void>((resolve, reject) => { socket.once("error", reject); socket.bind(port, listenIp, () => { socket.off("error", reject); resolve(); }); });
      } catch {
        ports.delete(port);
        socket.close();
        continue;
      }
      return { socket, port };
    }
    throw new CallVoiceRefusal("capacity", "No port is free.");
  }

  async function bind(session: Session, track: Track) {
    let allocated: { socket: Socket; port: number };
    try { allocated = await allocateSocket(); } catch { throw new CallVoiceRefusal("capacity", "No port is free to receive another track."); }
    const { socket, port } = allocated;
    socket.on("error", (error) => { log(`The port of track ${track.trackId} failed: ${error.message}`); endTrack(session, track, "failed", "receive_failed", true); });
    socket.on("message", (datagram, remote) => {
      // Whatever one packet does wrong ends its track, never the service.
      try { receive(session, track, datagram, remote.address + " " + remote.port); } catch (error) { fail(session, track, error); }
    });
    track.socket = socket;
    track.port = port;
  }

  function closeVoice(session: Session) {
    const voice = session.voice;
    if (!voice) return;
    clearVoice(session, false);
    session.voice = undefined;
    voice.socket.close();
    ports.delete(voice.port);
  }

  /** Paces queued voice packets to the media entry at their Opus frame durations. */
  function paceVoice(session: Session, at: number) {
    const voice = session.voice;
    if (!voice || voice.state !== "ready" || !voice.target || session.held) return;
    while (voice.queue.length) {
      const current = voice.queue[0];
      if (!current.packets.length) {
        if (!current.ended) break;
        voice.queue.shift();
        voice.byNumber.delete(current.number);
        notice(session, { type: "played", utterance: current.number, playedMs: Math.round(current.playedMs), done: true });
        continue;
      }
      if (current.nextSendAt !== undefined && at < current.nextSendAt) break;
      const packet = current.packets.shift()!;
      voice.queuedBytes = Math.max(0, voice.queuedBytes - packet.payload.byteLength);
      const rtp = writeRtp({
        marker: current.playedMs === 0, payloadType: voice.payloadType, sequence: voice.sequence++ & 0xffff,
        timestamp: voice.timestamp >>> 0, ssrc: voice.ssrc, payload: packet.payload,
      });
      voice.timestamp = (voice.timestamp + Math.round(packet.durationMs * (OPUS_CLOCK / 1000))) >>> 0;
      const datagram = voice.srtp ? voice.srtp.protect(rtp) : rtp;
      voice.socket.send(datagram, voice.target.port, voice.target.ip, (error) => {
        if (error) log(`Sending voice RTP for session ${session.sessionId} failed: ${error.message}`);
      });
      current.playedMs += packet.durationMs;
      current.nextSendAt = (current.nextSendAt ?? at) + packet.durationMs;
    }
  }

  function fail(session: Session, track: Track, error: unknown) {
    log(`Track ${track.trackId} failed: ${(error as Error)?.message ?? error}`);
    endTrack(session, track, "failed", "receive_failed", true);
  }

  function closeSession(session: Session, reason: string) {
    if (sessions.get(session.sessionId) !== session) return;
    sessions.delete(session.sessionId);
    for (const track of session.tracks.values()) endTrack(session, track, "stopped", reason, false);
    closeVoice(session);
    endStream(session, closeCodes.normal, reason);
    if (!sessions.size) { clearInterval(timer); timer = undefined; }
  }

  /* What time does: packets that waited long enough, a voice whose packets stopped, the stream's pings and its end. */
  let timer: NodeJS.Timeout | undefined;
  function tick() {
    const at = now();
    for (const session of [...sessions.values()]) {
      for (const track of [...session.tracks.values()]) {
        if (!live(track)) continue;
        try {
          for (const ordered of track.buffer.due(at)) hear(session, track, ordered);
          // A microphone muted in the middle of a word sends nothing more: its voice ended with its last packet.
          if (track.speaking && at - track.lastPacketAt >= hangoverMs + CALL_VOICE_RPC.jitterMs) endVoice(session, track);
        } catch (error) { fail(session, track, error); }
      }
      paceVoice(session, at);
      const stream = session.stream;
      if (stream) {
        if (at - stream.lastReceivedAt >= CALL_VOICE_RPC.streamIdleSeconds * 1000) endStream(session, closeCodes.policy, "Nothing came on the stream.");
        else if (at - stream.lastSentAt >= CALL_VOICE_RPC.streamPingSeconds * 1000) sendText(session, { type: "ping" });
        session.touchedAt = at;
      } else if (at - session.touchedAt >= sessionIdleMs) {
        // Its holder is gone and none took over: nothing listens on for a call nobody answers for.
        log(`Session ${session.sessionId} is closed: no stream and no request for ${sessionIdleMs / 1000} seconds.`);
        closeSession(session, "idle");
      }
    }
  }
  function running() {
    timer ??= setInterval(tick, TICK_MS);
    timer.unref();
  }

  const handlers: { [M in CallVoiceRpcMethod]: (request: Record<string, unknown>) => Promise<CallVoiceRpc[M]["response"]> | CallVoiceRpc[M]["response"] } = {
    "node.describe": (): CallVoiceNode => ({
      protocol: CALL_VOICE_RPC.version, nodeId: options.nodeId, bootId,
      codec: options.codec ? { name: options.codec.name, version: options.codec.version } : { name: "none", version: "0" },
      hears, speaks, sessions: sessions.size, tracks: liveTracks(), capacity: options.capacity,
    }),
    "session.open"(request) {
      idOf(request.operationId, "operationId");
      const sessionId = idOf(request.sessionId, "sessionId"), workspace = textOf(request.workspace, "workspace"), callId = textOf(request.callId, "callId"), epoch = wholeOf(request.epoch, "epoch");
      const existing = sessions.get(sessionId);
      if (existing) {
        if (existing.workspace !== workspace || existing.callId !== callId || existing.epoch !== epoch) throw new CallVoiceRefusal("conflict", "This session belongs to another call or epoch.");
        existing.touchedAt = now();
        return describe(existing);
      }
      const ofCall = [...sessions.values()].filter((session) => session.workspace === workspace && session.callId === callId);
      if (ofCall.some((session) => session.epoch > epoch)) throw new CallVoiceRefusal("conflict", "The call has a session of a newer epoch.");
      for (const older of ofCall.filter((session) => session.epoch < epoch)) closeSession(older, "epoch");
      if (sessions.size >= options.capacity.sessions) throw new CallVoiceRefusal("capacity", "This service holds as many sessions as it may.");
      const session: Session = { sessionId, workspace, callId, epoch, fence: 0, held: false, tracks: new Map(), nextTrack: 1, notices: [], touchedAt: now() };
      sessions.set(sessionId, session);
      running();
      return describe(session);
    },
    "session.get": (request) => describe(sessionOf(request.sessionId)),
    "session.close"(request) {
      const session = sessions.get(idOf(request.sessionId, "sessionId"));
      if (session) closeSession(session, "closed");
      return { closed: !!session };
    },
    async "track.add"(request) {
      idOf(request.operationId, "operationId");
      const session = sessionOf(request.sessionId);
      const trackId = idOf(request.trackId, "trackId"), participant = textOf(request.participant, "participant");
      const format = request.format as VoiceFormat;
      if (!(voiceFormats as readonly unknown[]).includes(format)) throw invalid("format is opus or pcm16.");
      const answer = (track: Track) => ({ track: track.number, target: { ip: options.receiveIp, port: track.port } });
      const existing = session.tracks.get(trackId);
      if (existing) {
        if (!live(existing) || existing.participant !== participant || existing.format !== format) throw new CallVoiceRefusal("conflict", "This track was made otherwise, or has ended.");
        return answer(existing);
      }
      if (!hears.includes(format)) throw new CallVoiceRefusal("unsupported", "This service has no codec: it hears a track as Opus only.");
      if (liveTracks() >= options.capacity.tracks) throw new CallVoiceRefusal("capacity", "This service hears as many tracks as it may.");
      if (session.nextTrack > 0xffff) throw new CallVoiceRefusal("capacity", "This session has had as many tracks as a stream can number.");
      const track: Track = {
        trackId, number: session.nextTrack++, participant, format, state: "allocated", port: 0, extender: sequenceExtender(), buffer: reorderBuffer<RtpPacket>(CALL_VOICE_RPC.jitterMs),
        frames: 0, withoutLevel: 0, undecoded: 0, speaking: false, lastVoiceMs: 0, lastPacketAt: 0, mediaMs: 0, preroll: [],
      };
      // Listed before its port is bound, so that the same request sent again does not make a second one.
      session.tracks.set(trackId, track);
      try { await bind(session, track); } catch (error) { session.tracks.delete(trackId); throw error; }
      if (sessions.get(session.sessionId) !== session || !live(track)) {
        track.socket?.close();
        ports.delete(track.port);
        throw new CallVoiceRefusal("not_found", "The session was closed.");
      }
      return answer(track);
    },
    "track.start"(request) {
      const session = sessionOf(request.sessionId), track = trackOf(session, request.trackId);
      if (!live(track)) throw new CallVoiceRefusal("conflict", "This track has ended.");
      const parameters = recordOf(request.rtpParameters, "rtpParameters");
      const codec = Array.isArray(parameters.codecs) ? parameters.codecs.map((entry) => recordOf(entry, "A codec")).find((entry) => String(entry.mimeType).toLowerCase() === "audio/opus") : undefined;
      if (!codec) throw new CallVoiceRefusal("unsupported", "A track is heard as Opus: the call carries nothing else as audio.");
      const payloadType = codec.payloadType;
      if (typeof payloadType !== "number" || !Number.isInteger(payloadType) || payloadType < 0 || payloadType > 127) throw invalid("The Opus codec names its payload type.");
      if (Number(codec.clockRate ?? OPUS_CLOCK) !== OPUS_CLOCK) throw new CallVoiceRefusal("unsupported", "Opus over RTP has a clock of 48 kHz.");
      const extension = Array.isArray(parameters.headerExtensions) ? parameters.headerExtensions.map((entry) => recordOf(entry, "A header extension")).find((entry) => entry.uri === AUDIO_LEVEL_URI) : undefined;
      const levelId = typeof extension?.id === "number" && Number.isInteger(extension.id) && extension.id >= 1 && extension.id <= 255 ? extension.id : undefined;
      const encoding = Array.isArray(parameters.encodings) && parameters.encodings.length ? recordOf(parameters.encodings[0], "An encoding") : undefined;
      const ssrc = typeof encoding?.ssrc === "number" && Number.isInteger(encoding.ssrc) && encoding.ssrc >= 0 && encoding.ssrc <= 0xffffffff ? encoding.ssrc : undefined;
      // A port is used again by later tracks: the source number is what keeps a track to its own exit's packets.
      if (ssrc === undefined) throw invalid("What the exit sends names its source number (encodings[0].ssrc).");
      let srtp: SrtpContext | undefined;
      if (request.srtp !== undefined) {
        const given = recordOf(request.srtp, "srtp");
        if (!(mediaSrtpSuites as readonly unknown[]).includes(given.cryptoSuite) || typeof given.keyBase64 !== "string") throw invalid("srtp is a crypto suite of " + mediaSrtpSuites.join(", ") + " and its key in base64.");
        try { srtp = srtpContext(given as unknown as MediaSrtpParameters); } catch (error) { if (error instanceof SrtpKeyError) throw invalid(error.message); throw error; }
      } else if (!onlyLoopback) {
        throw invalid("A track that may reach this service from another host is sent with SRTP only.");
      }
      track.started = { payloadType, ssrc, ...(levelId === undefined ? {} : { levelId }), ...(srtp ? { srtp } : {}) };
      if (track.format === "pcm16") track.decoder ??= options.codec!.decoder();
      if (track.state === "allocated") track.state = "ready";
      return { ready: true as const };
    },
    "track.stop"(request) {
      const session = sessionOf(request.sessionId);
      const track = session.tracks.get(idOf(request.trackId, "trackId"));
      const reason = textOf(request.reason, "reason", 200);
      return { stopped: !!track && endTrack(session, track, "stopped", reason, false) };
    },
    async "voice.open"(request) {
      idOf(request.operationId, "operationId");
      const session = sessionOf(request.sessionId);
      const answer = (voice: VoiceOutput) => ({
        source: { ip: options.receiveIp, port: voice.port },
        rtpParameters: {
          codecs: [{ kind: "audio" as const, mimeType: "audio/opus", payloadType: voice.payloadType, clockRate: OPUS_CLOCK, channels: 2 }],
          encodings: [{ ssrc: voice.ssrc }],
        },
        ...(voice.sendSrtp ? { srtp: voice.sendSrtp } : {}),
      });
      if (session.voice) return answer(session.voice);
      let allocated: { socket: Socket; port: number };
      try { allocated = await allocateSocket(); } catch { throw new CallVoiceRefusal("capacity", "No port is free for the agent's voice."); }
      const sendSrtp: MediaSrtpParameters | undefined = onlyLoopback ? undefined : { cryptoSuite: "AES_CM_128_HMAC_SHA1_80", keyBase64: randomBytes(30).toString("base64") };
      const voice: VoiceOutput = {
        state: "allocated", port: allocated.port, socket: allocated.socket, ssrc: randomInt(1, 0xffffffff), payloadType: 111, sequence: 0, timestamp: 0,
        ...(sendSrtp ? { sendSrtp, srtp: srtpContext(sendSrtp) } : {}), queue: [], byNumber: new Map(), queuedBytes: 0,
      };
      allocated.socket.on("error", (error) => log(`Voice port for session ${session.sessionId} failed: ${error.message}`));
      if (sessions.get(session.sessionId) !== session) {
        allocated.socket.close();
        ports.delete(allocated.port);
        throw new CallVoiceRefusal("not_found", "The session was closed.");
      }
      session.voice = voice;
      return answer(voice);
    },
    "voice.start"(request) {
      const session = sessionOf(request.sessionId);
      const voice = session.voice;
      if (!voice) throw new CallVoiceRefusal("not_found", "Open the session's voice before starting it.");
      const target = recordOf(request.target, "target");
      const ip = textOf(target.ip, "target.ip", 64), port = wholeOf(target.port, "target.port");
      const rtcpPort = target.rtcpPort === undefined ? undefined : wholeOf(target.rtcpPort, "target.rtcpPort");
      if (!isIP(ip) || port < 1 || port > 65535 || (rtcpPort !== undefined && (rtcpPort < 1 || rtcpPort > 65535))) throw invalid("target names an IP address and valid port.");
      if (request.srtp !== undefined) {
        const given = recordOf(request.srtp, "srtp");
        if (!(mediaSrtpSuites as readonly unknown[]).includes(given.cryptoSuite) || typeof given.keyBase64 !== "string") throw invalid("srtp is a crypto suite of " + mediaSrtpSuites.join(", ") + " and its key in base64.");
      } else if (!loopbackAddress(ip)) {
        throw invalid("A voice sent to another host carries SRTP only.");
      }
      voice.target = { ip, port, ...(rtcpPort !== undefined ? { rtcpPort } : {}) };
      voice.state = "ready";
      return { ready: true as const };
    },
    "voice.clear"(request) {
      const session = sessionOf(request.sessionId);
      if (request.hold !== undefined && typeof request.hold !== "boolean") throw invalid("hold is true or false.");
      if (request.hold !== undefined) session.held = request.hold;
      const cut = clearVoice(session, true);
      return { cleared: cut.cleared, ...(cut.utterance !== undefined ? { utterance: cut.utterance } : {}), playedMs: cut.playedMs, held: session.held };
    },
  };

  return {
    isMethod: (method: string): method is CallVoiceRpcMethod => (callVoiceRpcMethods as readonly string[]).includes(method),
    async handle<M extends CallVoiceRpcMethod>(method: M, input: unknown): Promise<CallVoiceRpc[M]["response"]> {
      if (closed) throw new CallVoiceRefusal("unavailable", "The service is stopping.");
      return handlers[method](recordOf(input, "The request"));
    },
    /**
     * Whether a stream of this session may be opened with this fence, before the connection is upgraded: throws the
     * refusal otherwise. A fence below the highest the session saw is a holder that was replaced.
     */
    streamAllowed(sessionId: string, fence: number) {
      if (closed) throw new CallVoiceRefusal("unavailable", "The service is stopping.");
      const session = sessions.get(sessionId);
      if (!session) throw new CallVoiceRefusal("not_found", "There is no such session.");
      if (!Number.isSafeInteger(fence) || fence < 1) throw invalid("A stream is opened with its holder's fence, a whole number from 1.");
      if (streamOpening(session.fence, fence) === "refuse") throw new CallVoiceRefusal("stale_fence", "A holder with a newer lease has this session's stream.");
      return session.sessionId;
    },
    /** Gives the session its stream, in place of the one it had: the handlers the connection is read with. */
    attach(sessionId: string, fence: number, socket: StreamSocket): StreamHandlers {
      const session = sessions.get(sessionId);
      if (!session || streamOpening(session.fence, fence) === "refuse") {
        socket.close(closeCodes.policy, "A holder with a newer lease has this session's stream.");
        return { text() {}, binary() {}, closed() {} };
      }
      endStream(session, closeCodes.policy, "Another stream of this session was opened.");
      const at = now();
      const stream: Stream = { socket, fence, lastReceivedAt: at, lastSentAt: at, dropped: 0 };
      session.fence = fence;
      session.stream = stream;
      session.touchedAt = at;
      for (const message of session.notices.splice(0)) sendText(session, message);
      const mine = () => session.stream === stream;
      const broken = (problem: string) => { if (mine()) endStream(session, closeCodes.protocolError, problem); };
      return {
        text(text) {
          if (!mine()) return;
          stream.lastReceivedAt = now();
          const read = readVoiceStreamMessage(text);
          if ("problem" in read) return broken(read.problem);
          if (read.message.type === "voice" || read.message.type === "played" || read.message.type === "track.closed") return broken("Only the service says this.");
          if (read.message.type === "clear") {
            clearVoice(session, true);
          } else if (read.message.type === "utterance") {
            const voice = session.voice;
            if (!voice || session.held) return;
            if (voice.queue.length >= MAX_VOICE_UTTERANCES) return broken("Too many queued utterances.");
            if (voice.byNumber.has(read.message.utterance)) return broken("Duplicate utterance number.");
            if (read.message.format === "pcm16" && !options.codec?.encoder) return broken("This service has no Opus encoder for PCM.");
            const encoder = read.message.format === "pcm16" ? options.codec!.encoder!(read.message.sampleRate ?? VOICE_PCM.hearRate) : undefined;
            const queued: QueuedUtterance = {
              number: read.message.utterance, format: read.message.format, sampleRate: read.message.sampleRate, encoder,
              pcmBuffer: new Uint8Array(0), packets: [], ended: false, playedMs: 0,
            };
            voice.queue.push(queued);
            voice.byNumber.set(queued.number, queued);
          } else if (read.message.type === "end") {
            const voice = session.voice;
            const target = voice?.byNumber.get(read.message.utterance);
            if (!voice || !target) return;
            if (target.format === "pcm16" && target.encoder && target.pcmBuffer.byteLength > 0) {
              const frameBytes = ((target.sampleRate ?? VOICE_PCM.hearRate) / 50) * 2;
              const padded = new Uint8Array(frameBytes);
              padded.set(target.pcmBuffer.subarray(0, frameBytes));
              const encoded = target.encoder.encode(padded);
              if (target.packets.length >= MAX_VOICE_PACKETS || voice.queuedBytes + encoded.byteLength > MAX_VOICE_QUEUE_BYTES) {
                return broken("Voice output queue exceeded its limit.");
              }
              target.packets.push({ payload: encoded, durationMs: 20 });
              voice.queuedBytes += encoded.byteLength;
              target.pcmBuffer = new Uint8Array(0);
            }
            target.ended = true;
            paceVoice(session, now());
          }
        },
        binary(bytes) {
          if (!mine()) return;
          stream.lastReceivedAt = now();
          const read = decodeVoiceFrame(bytes);
          if ("problem" in read) return broken(read.problem);
          if (read.frame.direction !== "say") return broken("The workspace sends only what is to be said.");
          const voice = session.voice;
          if (session.held || !voice) return;
          const target = voice.byNumber.get(read.frame.stream);
          if (!target || target.ended) return;
          if (read.frame.format === "opus") {
            const durationMs = opusPacketMs(read.frame.payload);
            if (durationMs !== undefined) {
              if (target.packets.length >= MAX_VOICE_PACKETS || voice.queuedBytes + read.frame.payload.byteLength > MAX_VOICE_QUEUE_BYTES) {
                return broken("Voice output queue exceeded its limit.");
              }
              target.packets.push({ payload: Uint8Array.from(read.frame.payload), durationMs });
              voice.queuedBytes += read.frame.payload.byteLength;
            }
          } else if (target.encoder) {
            if (target.pcmBuffer.byteLength + read.frame.payload.byteLength > MAX_VOICE_PCM_BUFFER_BYTES) {
              return broken("Voice output PCM buffer exceeded its limit.");
            }
            const frameBytes = ((target.sampleRate ?? VOICE_PCM.hearRate) / 50) * 2;
            const combined = new Uint8Array(target.pcmBuffer.byteLength + read.frame.payload.byteLength);
            combined.set(target.pcmBuffer);
            combined.set(read.frame.payload, target.pcmBuffer.byteLength);
            let at = 0;
            while (at + frameBytes <= combined.byteLength) {
              const encoded = target.encoder.encode(combined.subarray(at, at + frameBytes));
              if (target.packets.length >= MAX_VOICE_PACKETS || voice.queuedBytes + encoded.byteLength > MAX_VOICE_QUEUE_BYTES) {
                return broken("Voice output queue exceeded its limit.");
              }
              target.packets.push({ payload: encoded, durationMs: 20 });
              voice.queuedBytes += encoded.byteLength;
              at += frameBytes;
            }
            target.pcmBuffer = combined.subarray(at);
          }
          paceVoice(session, now());
        },
        closed() { if (mine()) { session.stream = undefined; clearVoice(session, false); ended(session, stream); } },
      };
    },
    /** What the service holds, for its tests. */
    inspect: () => [...sessions.values()].map((session) => ({ ...describe(session), held: session.held, stream: !!session.stream, ports: [...session.tracks.values()].filter(live).map((track) => track.port) })),
    /** Runs what time does now, for a test that does not wait for it. */
    tick,
    async close() {
      closed = true;
      for (const session of [...sessions.values()]) closeSession(session, "shutdown");
      clearInterval(timer);
    },
  };
}
