import type { TrackSource } from "./call.ts";
import { loopbackAddress, type MediaEndpointRef, type MediaExitTarget, type MediaRtpParameters, type MediaSrtpParameters } from "./media-service.ts";

/*
 * The call voice service's protocol (MA2, MA3; docs/design/agent-host.md, sections 2 to 4): what the workspace's RTC
 * module and the service that carries an agent's hearing and voice say to each other. The project's own service is
 * services/call-voice; any service that speaks this protocol can take its place, which is configuration
 * (`rtc.callVoiceUrl`). It is written here because both sides are packages of their own and neither imports the other.
 *
 * - Only the workspace calls it. Every request is `POST <url>/rpc/<method>` with a JSON body, signed with the
 *   deployment's shared secret (`rtc.callVoiceSecret`) as the media service's RPC is: HMAC-SHA-256 over
 *   `callVoiceSigningText`, a timestamp accepted for `CALL_VOICE_RPC.skewSeconds`, a nonce accepted once. Answers
 *   are signed over the request's nonce. The service holds no model key and calls no model.
 * - A session is one call's agent at one media epoch. It hears through tracks: for each microphone the workspace
 *   adds, the service opens a receiving address, the workspace checks it against its allowlist and asks the media
 *   service for an exit there, and the service says it is ready before the exit is resumed, as a recorder does.
 * - It speaks through one voice: the service answers the address it will send from and what it will send, the
 *   workspace asks the media service for an entry that accepts packets from that address alone, and tells the
 *   service where the entry listens.
 * - Audio travels between the service and the workspace on one stream per session: `GET <url>/sessions/<id>/stream`,
 *   upgraded to a WebSocket. Its opening is signed like a request, as the method `session.stream`, over the canonical
 *   text of the session's id and the fence (`voiceStreamSigned`), so that neither can be changed in the address; the
 *   service refuses an address whose values differ from what was signed. Binary messages are audio frames
 *   (`encodeVoiceFrame`), text messages control (`VoiceStreamMessage`).
 * - The stream carries everyone's audio and the agent's speech, so it is protected as the RTP beside it is: the
 *   service's address is `https` unless it is a loopback address (`callVoiceAddressProblem`), as an exit off its host
 *   carries SRTP. The RPC's signatures prove who asks; they do not hide what is sent.
 * - One holder at a time: the workspace's holder opens the stream with the fencing token of its lease. The service
 *   keeps the stream with the highest fence; an opening with a lower one is `stale_fence`, and one with the same
 *   fence replaces the stream it equals, since only that holder has it and its earlier connection is the dead one
 *   (`streamOpening`). A holder that was replaced is cut off here whatever it believes.
 * - A stream that ends, or on which nothing arrived for `streamIdleSeconds`, ends what the voice was playing: the
 *   service drops its queue at once and plays nothing until a stream gives it more. Each side sends `ping` every
 *   `streamPingSeconds` while it has nothing else to send. So a hold or a stop that reached no worker still silences
 *   the agent once its holder is gone, and a holder that lives reads the delegation again at every renewal.
 * - A track's audio comes as it is in the call, Opus packets, or decoded to 16-bit PCM at 16 kHz mono where the
 *   workspace asked for it; the voice takes Opus packets or 16-bit PCM, which the service encodes. Nothing else is
 *   transcoded anywhere. The service keeps no audio once it is sent on.
 */

export const CALL_VOICE_RPC = {
  version: 1,
  skewSeconds: 60,
  secretBytes: 32,
  bodyBytes: 512 * 1024,
  /** The most one audio frame's payload holds: 100 ms of 16-bit PCM at 48 kHz, stereo, rounded up. */
  frameBytes: 32 * 1024,
  /** The reordering buffer of a track, in milliseconds: two packets of 20 ms. */
  jitterMs: 40,
  /** How often each side of a stream sends at least a `ping`, and after how long of nothing the stream counts as ended, in seconds. */
  streamPingSeconds: 1,
  streamIdleSeconds: 3,
  headers: { timestamp: "x-workspace-call-voice-timestamp", nonce: "x-workspace-call-voice-nonce", signature: "x-workspace-call-voice-signature" },
} as const;

/** What a signed opening of a session's stream is signed as. */
export const CALL_VOICE_STREAM_METHOD = "session.stream";

export const callVoiceRoutes = {
  ready: "health/ready",
  rpc: (method: CallVoiceRpcMethod) => `rpc/${method}`,
  /** A session's stream, opened with the holder's fence. */
  stream: (sessionId: string, fence: number) => `sessions/${encodeURIComponent(sessionId)}/stream?fence=${fence}`,
} as const;

/**
 * What the opening of a session's stream is signed over, as the request's body would be: the session's id and the
 * fence, keys in this order. The address repeats both, and the service compares.
 */
export const voiceStreamSigned = (sessionId: string, fence: number) => JSON.stringify({ sessionId, fence });

/**
 * What an opening of a session's stream does, given the highest fence a stream of the session was opened with (0
 * before any): a lower fence is refused, an equal one replaces the stream it equals, a higher one takes over.
 */
export const streamOpening = (highest: number, fence: number): "refuse" | "replace" | "take" => fence < highest ? "refuse" : fence === highest && highest > 0 ? "replace" : "take";

/**
 * What is wrong with a call voice service's address, or `undefined`: it is `https`, or `http` to a loopback address
 * given as an address, since a name can be pointed elsewhere. It carries no credentials.
 */
export function callVoiceAddressProblem(address: string): string | undefined {
  const url = URL.parse(address);
  if (!url || url.username || url.password) return "The call voice service's address is a URL without credentials.";
  if (url.protocol === "https:") return undefined;
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (url.protocol === "http:" && loopbackAddress(host)) return undefined;
  return "The call voice service is reached over https, or over http on a loopback address: its stream carries what people say.";
}

/** The text both sides sign: the media service's shape, with a prefix of its own so that neither is replayed to the other. */
export const callVoiceSigningText = (part: { direction: "request" | "response"; method: string; timestamp: string; nonce: string; bodySha256: string }) =>
  ["open-workspace-call-voice-rpc-v1", part.direction, part.method, part.timestamp, part.nonce, part.bodySha256].join("\n");

export const callVoiceErrors = ["unauthenticated", "invalid_request", "not_found", "stale_fence", "conflict", "capacity", "unavailable", "unsupported"] as const;
export type CallVoiceErrorCode = (typeof callVoiceErrors)[number];
export const callVoiceStatus: Record<CallVoiceErrorCode, number> = {
  unauthenticated: 401, invalid_request: 400, not_found: 404, stale_fence: 409, conflict: 409, capacity: 503, unavailable: 503, unsupported: 422,
};
export interface CallVoiceErrorBody { error: { code: CallVoiceErrorCode; message: string } }

/** How audio crosses the stream: Opus packets as the call carries them, or 16-bit little-endian PCM. */
export const voiceFormats = ["opus", "pcm16"] as const;
export type VoiceFormat = (typeof voiceFormats)[number];
/** The PCM a track is decoded to, and the rates a voice's PCM may come at: the rates libopus codes without resampling. */
export const VOICE_PCM = { hearRate: 16_000, sayRates: [8_000, 12_000, 16_000, 24_000, 48_000], channels: 1 } as const;

export interface CallVoiceNode {
  protocol: number;
  nodeId: string;
  bootId: string;
  /** What codes Opus where it must, and its version: `none` for a service that only passes Opus through. */
  codec: { name: string; version: string };
  /** The formats it hears in and speaks from. A service without a codec offers `opus` alone. */
  hears: VoiceFormat[];
  speaks: VoiceFormat[];
  sessions: number;
  tracks: number;
  capacity: { sessions: number; tracks: number };
}

export const voiceTrackStates = ["allocated", "ready", "receiving", "stopped", "failed"] as const;
export interface CallVoiceTrack { trackId: string; track: number; participant: string; format: VoiceFormat; state: (typeof voiceTrackStates)[number]; reason?: string }
export interface CallVoiceSession {
  sessionId: string;
  callId: string;
  epoch: number;
  /** The highest fence a stream of the session was opened with; 0 before any. */
  fence: number;
  tracks: CallVoiceTrack[];
  voice: "none" | "allocated" | "ready";
}

export interface CallVoiceRpc {
  "node.describe": { request: Record<string, never>; response: CallVoiceNode };
  /** Opens a session, or answers the one this id has. A session of an older epoch of the call is closed. */
  "session.open": { request: { operationId: string; sessionId: string; workspace: string; callId: string; epoch: number }; response: CallVoiceSession };
  "session.get": { request: { sessionId: string }; response: CallVoiceSession };
  /** Ends the session, its tracks, its voice and its stream. A session that is not there is answered `closed: false`. */
  "session.close": { request: { sessionId: string }; response: { closed: boolean } };
  /** Opens a receiving address for one microphone and answers it, with the number its frames carry on the stream. */
  "track.add": { request: { operationId: string; sessionId: string; trackId: string; participant: string; format: VoiceFormat }; response: { track: number; target: MediaExitTarget } };
  /** Starts listening with what the exit sends; answers once it can receive, which is when the exit is resumed. */
  "track.start": { request: { sessionId: string; trackId: string; rtpParameters: MediaRtpParameters; srtp?: MediaSrtpParameters }; response: { ready: true } };
  "track.stop": { request: { sessionId: string; trackId: string; reason: string }; response: { stopped: boolean } };
  /** Makes the session's voice: the address it will send from and what it will send, for the media service's entry. */
  "voice.open": { request: { operationId: string; sessionId: string }; response: { source: MediaExitTarget; rtpParameters: MediaRtpParameters; srtp?: MediaSrtpParameters } };
  /** Says where the entry listens. From then on what the stream is given to say is sent there. */
  "voice.start": { request: { sessionId: string; target: MediaExitTarget; srtp?: MediaSrtpParameters }; response: { ready: true } };
  /**
   * Drops what the voice is playing and has queued, at once, from any process of the workspace, the holder or not: a
   * hold or a stop made on an API machine needs no stream and no worker. `hold: true` also makes the service play
   * nothing the stream gives it until a `voice.clear` with `hold: false`, so a holder that missed the notice stays
   * silent. Answers what was cut and how much of it had been played.
   */
  "voice.clear": { request: { sessionId: string; hold?: boolean }; response: { cleared: boolean; utterance?: number; playedMs: number; held: boolean } };
}
export type CallVoiceRpcMethod = keyof CallVoiceRpc;
export const callVoiceRpcMethods = [
  "node.describe", "session.open", "session.get", "session.close", "track.add", "track.start", "track.stop", "voice.open", "voice.start", "voice.clear",
] as const satisfies readonly CallVoiceRpcMethod[];

/*
 * The entry (MA3): the media RPC's way in for the agent's voice, the counterpart of an exit. A plain RTP transport
 * without comedia, connected to the one address the call voice service sends from, and a producer on it. The media
 * service accepts packets from that address alone, and only an address its deployment allows; across hosts the entry
 * carries SRTP. It belongs to the agent's endpoint, so the lease, the epoch and the cascade of closing hold for it.
 * These methods join `MediaRpc` in the change that adds their handlers to the media service and its stand-in, which
 * both list every method.
 */
export interface MediaEntry {
  entryHandle: string;
  /** The producer made on the entry, which the workspace keeps as it keeps a device's: the call's devices consume it. */
  producerHandle: string;
  kind: "audio";
  /** Where the entry listens: what the sender is told to send to. */
  target: MediaExitTarget;
  /** The media node's own SRTP parameters, for what it sends back (RTCP), when the entry carries SRTP. */
  sendSrtp?: MediaSrtpParameters;
}
export interface MediaEntryRpc {
  "entry.create": {
    request: MediaEndpointRef & { operationId: string; source: MediaExitTarget; kind: "audio"; trackSource: Extract<TrackSource, "microphone">; rtpParameters: MediaRtpParameters; srtp?: MediaSrtpParameters };
    response: MediaEntry;
  };
  /** Closes the entry and its producer. An entry that is already gone is answered `closed: false`. */
  "entry.close": { request: MediaEndpointRef & { entryHandle: string }; response: { closed: boolean } };
}
export const mediaEntryMethods = ["entry.create", "entry.close"] as const satisfies readonly (keyof MediaEntryRpc)[];

/*
 * The stream's audio frames. One binary message is one frame: a header of `VOICE_FRAME_HEADER` bytes, big-endian,
 * then the payload.
 *
 *   0      direction: 1 heard (service to workspace), 2 say (workspace to service)
 *   1      format: 1 opus (one packet), 2 pcm16
 *   2-3    heard: the track's number; say: the utterance's number
 *   4-7    sequence, rising by one per frame of its track or utterance
 *   8-11   timestamp, in units of 1/48000 s from the track's or utterance's first frame
 *   12     level: 0 to 127, the audio level in -dBov as RFC 6464 writes it; 255 when unknown
 *   13     flags: bit 0, voice activity
 */
export const VOICE_FRAME_HEADER = 14;
export interface VoiceFrame {
  direction: "heard" | "say";
  format: VoiceFormat;
  /** The track's number for a heard frame, the utterance's for one to say. */
  stream: number;
  sequence: number;
  timestamp: number;
  /** 0 (loudest) to 127 (silence), or `undefined` when the sender gave none. */
  level?: number;
  voice: boolean;
  payload: Uint8Array;
}

export function encodeVoiceFrame(frame: VoiceFrame): Uint8Array {
  if (frame.payload.byteLength > CALL_VOICE_RPC.frameBytes) throw new RangeError("An audio frame holds at most " + CALL_VOICE_RPC.frameBytes + " bytes.");
  // The header has 16 bits for the track's or utterance's number and 32 for the others: a larger one would be written as another's.
  if (!Number.isInteger(frame.stream) || frame.stream < 0 || frame.stream > 0xffff) throw new RangeError("A frame's track or utterance number is a whole number from 0 to 65535.");
  for (const count of [frame.sequence, frame.timestamp]) if (!Number.isInteger(count) || count < 0 || count > 0xffffffff) throw new RangeError("A frame's sequence and timestamp are whole numbers of 32 bits.");
  const bytes = new Uint8Array(VOICE_FRAME_HEADER + frame.payload.byteLength);
  const view = new DataView(bytes.buffer);
  view.setUint8(0, frame.direction === "heard" ? 1 : 2);
  view.setUint8(1, frame.format === "opus" ? 1 : 2);
  view.setUint16(2, frame.stream);
  view.setUint32(4, frame.sequence);
  view.setUint32(8, frame.timestamp);
  view.setUint8(12, frame.level === undefined ? 255 : Math.min(127, Math.max(0, Math.round(frame.level))));
  view.setUint8(13, frame.voice ? 1 : 0);
  bytes.set(frame.payload, VOICE_FRAME_HEADER);
  return bytes;
}

/** Reads one binary message: the frame, or what is wrong with it in words. The payload is a view, not a copy. */
export function decodeVoiceFrame(bytes: Uint8Array): { frame: VoiceFrame } | { problem: string } {
  if (bytes.byteLength < VOICE_FRAME_HEADER) return { problem: "An audio frame starts with a header of " + VOICE_FRAME_HEADER + " bytes." };
  if (bytes.byteLength - VOICE_FRAME_HEADER > CALL_VOICE_RPC.frameBytes) return { problem: "An audio frame holds at most " + CALL_VOICE_RPC.frameBytes + " bytes." };
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const direction = view.getUint8(0), format = view.getUint8(1), level = view.getUint8(12);
  if (direction !== 1 && direction !== 2) return { problem: "The direction is 1, heard, or 2, say." };
  if (format !== 1 && format !== 2) return { problem: "The format is 1, opus, or 2, pcm16." };
  if (level > 127 && level !== 255) return { problem: "The level is 0 to 127, or 255 when unknown." };
  const payload = bytes.subarray(VOICE_FRAME_HEADER);
  if (format === 2 && payload.byteLength % 2) return { problem: "16-bit PCM has an even number of bytes." };
  return { frame: {
    direction: direction === 1 ? "heard" : "say", format: format === 1 ? "opus" : "pcm16", stream: view.getUint16(2), sequence: view.getUint32(4),
    timestamp: view.getUint32(8), ...(level === 255 ? {} : { level }), voice: (view.getUint8(13) & 1) === 1, payload,
  } };
}

/*
 * The stream's text messages. The service tells when voice starts and ends on a track, so that the workspace decides
 * turns and barge-in without decoding (a service that passes Opus through reads the level a sender's packets carry,
 * and says of a track that carries none that it cannot tell voice, as `track.closed` with the reason `no_level`), how much of an utterance was played, and when a track ended on its own. The
 * workspace begins and ends an utterance, and clears what is queued: after `clear` the service plays nothing more of
 * any utterance begun before it.
 */
export type VoiceStreamMessage =
  | { type: "voice"; track: number; speaking: boolean; atMs: number }
  | { type: "played"; utterance: number; playedMs: number; done: boolean }
  | { type: "track.closed"; track: number; reason: string }
  | { type: "utterance"; utterance: number; format: VoiceFormat; sampleRate?: number }
  | { type: "end"; utterance: number }
  | { type: "clear" }
  /** Either side, when it has nothing else to send: the stream lives. */
  | { type: "ping" };

const whole = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/** Reads a text message of the stream: the message, or what is wrong with it. Both sides read it the same way. */
export function readVoiceStreamMessage(text: string): { message: VoiceStreamMessage } | { problem: string } {
  let value: unknown;
  try { value = JSON.parse(text); } catch { return { problem: "A text message is a JSON object." }; }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return { problem: "A text message is a JSON object." };
  const { type, track, speaking, atMs, utterance, playedMs, done, reason, format, sampleRate } = value as Record<string, unknown>;
  switch (type) {
    case "voice":
      return whole(track) && typeof speaking === "boolean" && whole(atMs) ? { message: { type, track, speaking, atMs } } : { problem: "`voice` names a track, whether it speaks and when." };
    case "played":
      return whole(utterance) && whole(playedMs) && typeof done === "boolean" ? { message: { type, utterance, playedMs, done } } : { problem: "`played` names an utterance, the milliseconds played and whether it is done." };
    case "track.closed":
      return whole(track) && typeof reason === "string" && reason.length <= 200 ? { message: { type, track, reason } } : { problem: "`track.closed` names a track and a reason." };
    case "utterance": {
      if (!whole(utterance) || (format !== "opus" && format !== "pcm16")) return { problem: "`utterance` names its number and its format, opus or pcm16." };
      if (format === "pcm16" && !(VOICE_PCM.sayRates as readonly unknown[]).includes(sampleRate)) return { problem: "PCM to say comes at " + VOICE_PCM.sayRates.join(", ") + " Hz." };
      return { message: { type, utterance, format, ...(format === "pcm16" ? { sampleRate: sampleRate as number } : {}) } };
    }
    case "end":
      return whole(utterance) ? { message: { type, utterance } } : { problem: "`end` names an utterance." };
    case "clear":
    case "ping":
      return { message: { type } };
    default:
      return { problem: "`type` is voice, played, track.closed, utterance, end, clear or ping." };
  }
}

/*
 * Opus packets, read without decoding (RFC 6716, section 3.1): the first byte says how long a frame is and how many
 * there are, which is all that pacing a voice, timing an utterance and writing an Ogg page need.
 */

/** The longest an Opus packet lasts, in milliseconds. */
export const OPUS_PACKET_MAX_MS = 120;
/** One frame of 20 ms of silence, mono: what a test stands a silent microphone on. */
export const OPUS_SILENCE: readonly number[] = [0xf8, 0xff, 0xfe];

/** How long an Opus packet lasts, in milliseconds, or `undefined` for bytes that are no Opus packet. */
export function opusPacketMs(packet: Uint8Array): number | undefined {
  if (!packet.byteLength) return undefined;
  const toc = packet[0], config = toc >> 3;
  const frameMs = config < 12 ? [10, 20, 40, 60][config % 4] : config < 16 ? [10, 20][config % 2] : [2.5, 5, 10, 20][config % 4];
  const code = toc & 3;
  let frames = code === 0 ? 1 : 2;
  if (code === 3) {
    if (packet.byteLength < 2) return undefined;
    frames = packet[1] & 0x3f;
    if (!frames) return undefined;
  }
  const ms = frameMs * frames;
  return ms <= OPUS_PACKET_MAX_MS ? ms : undefined;
}
