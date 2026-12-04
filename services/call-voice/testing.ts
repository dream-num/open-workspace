import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { createSocket } from "node:dgram";
import { request as httpRequest } from "node:http";
import type { Duplex } from "node:stream";
import {
  CALL_VOICE_RPC, CALL_VOICE_STREAM_METHOD, OPUS_SILENCE, VOICE_PCM, callVoiceRoutes, callVoiceSigningText, decodeVoiceFrame, encodeVoiceFrame, readVoiceStreamMessage, voiceStreamSigned,
  type CallVoiceRpc, type CallVoiceRpcMethod, type VoiceFrame, type VoiceStreamMessage,
} from "@open-workspace/core/call-voice-service";
import type { MediaExitTarget, MediaRtpParameters, MediaSrtpParameters } from "@open-workspace/core/media-service";
import type { VoiceCodec } from "./codec.ts";
import { AUDIO_LEVEL_URI, audioLevelExtension, writeRtp } from "./rtp.ts";
import { srtpContext } from "./srtp.ts";

/*
 * What the service's tests stand on, with no encoder and no media service: Opus packets made in code, a sender that
 * is a UDP socket, a codec that decodes nothing, and the workspace's side of the signed RPC and of the stream.
 *
 * - An Opus packet of 20 ms of silence is three fixed bytes (`OPUS_SILENCE`). A "voiced" packet differs only in the
 *   level its RTP header extension carries, which is what the service reads.
 * - The stand-in codec reads a packet's second byte as a loudness and answers that much PCM, so that the path of
 *   decoded audio and its measured level run where libopus is not built.
 */

export const OPUS_PAYLOAD_TYPE = 111;
/** The source number a stand-in exit sends from unless a test names another, as the exit's parameters say. */
export const EXIT_SSRC = 0x5eed5eed;
export const LEVEL_EXTENSION = 1;
/** What an exit says it sends: Opus at 48 kHz, with or without the audio level among its header extensions. */
export const exitParameters = (options: { ssrc?: number; level?: boolean } = {}): MediaRtpParameters => ({
  codecs: [{ mimeType: "audio/opus", payloadType: OPUS_PAYLOAD_TYPE, clockRate: 48000, channels: 2 }],
  headerExtensions: options.level === false ? [] : [{ uri: AUDIO_LEVEL_URI, id: LEVEL_EXTENSION }],
  encodings: [{ ssrc: options.ssrc ?? EXIT_SSRC }],
});

/** 20 ms of Opus the stand-in codec decodes at this loudness: 0 is silence, 127 full scale. Its bytes are a valid packet's first. */
export const loudPacket = (loudness: number) => new Uint8Array([OPUS_SILENCE[0], loudness & 0x7f, 0]);
export const silentPacket = () => new Uint8Array(OPUS_SILENCE);

/** A codec that decodes nothing: 20 ms of PCM at the loudness the packet's second byte says. */
export const standInCodec: VoiceCodec = {
  name: "stand-in", version: "0",
  decoder: () => ({
    decode(packet) {
      if (packet.byteLength < 3) throw new Error("not a packet");
      const samples = VOICE_PCM.hearRate / 50, pcm = new Uint8Array(samples * 2), view = new DataView(pcm.buffer);
      const value = packet[1] === 0xff ? 0 : Math.min(32767, (packet[1] & 0x7f) * 258);
      for (let index = 0; index < samples; index++) view.setInt16(index * 2, value, true);
      return pcm;
    },
  }),
};

/** A stand-in for a media service's exit: one source sending Opus over RTP to a track's address. */
export function standInExit(target: MediaExitTarget, options: { ssrc?: number; srtp?: MediaSrtpParameters; sequence?: number } = {}) {
  const socket = createSocket("udp4");
  const ssrc = options.ssrc ?? EXIT_SSRC;
  const srtp = options.srtp && srtpContext(options.srtp);
  let sequence = options.sequence ?? 1000, timestamp = 48_000;
  const dispatch = (bytes: Uint8Array) => new Promise<void>((resolve, reject) => socket.send(bytes, target.port, target.ip, (error) => error ? reject(error) : resolve()));
  return {
    ssrc,
    /** Makes the next packet without sending it: `level` in -dBov, or none for a sender that writes no level. */
    next(level: number | undefined, payload: Uint8Array = silentPacket(), change: { ssrc?: number; payloadType?: number } = {}) {
      const packet = writeRtp({
        payloadType: change.payloadType ?? OPUS_PAYLOAD_TYPE, sequence: sequence++, timestamp, ssrc: change.ssrc ?? ssrc, payload,
        ...(level === undefined ? {} : { extensions: new Map([[LEVEL_EXTENSION, audioLevelExtension(level)]]) }),
      });
      timestamp += 960;
      return srtp ? srtp.protect(packet) : packet;
    },
    dispatch,
    /** Sends `count` packets of 20 ms at one level. */
    async send(count: number, level: number | undefined, payload?: Uint8Array) { for (let index = 0; index < count; index++) await dispatch(this.next(level, payload)); },
    /** Lets time pass in the stream without a packet: a microphone that was muted, or packets that were lost. */
    skip(packets: number) { sequence += packets; timestamp += 960 * packets; },
    close: () => new Promise<void>((resolve) => socket.close(() => resolve())),
  };
}

const sha256 = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
const sign = (secret: string, part: Parameters<typeof callVoiceSigningText>[0]) => createHmac("sha256", secret).update(callVoiceSigningText(part)).digest("base64url");

export class RpcRefused extends Error {
  readonly status: number; readonly code: string; readonly signed: boolean;
  constructor(status: number, code: string, message: string, signed: boolean) { super(message); this.status = status; this.code = code; this.signed = signed; }
}

export interface StandInStream {
  frames: VoiceFrame[];
  messages: VoiceStreamMessage[];
  closed: Promise<{ code: number; reason: string }>;
  sendText(message: VoiceStreamMessage | string): void;
  sendFrame(frame: VoiceFrame | Uint8Array): void;

  /** Waits until the test's condition holds on what has arrived. */
  until(condition: (stream: StandInStream) => boolean, withinMs?: number): Promise<void>;
  end(): void;
}

/** The workspace's side: signed requests whose answers are checked, and a session's stream. */
export function standInWorkspace(url: string, secret: string, now: () => number = Date.now) {
  const headers = (method: string, body: string) => {
    const timestamp = String(now()), nonce = randomBytes(18).toString("base64url");
    return { [CALL_VOICE_RPC.headers.timestamp]: timestamp, [CALL_VOICE_RPC.headers.nonce]: nonce,
      [CALL_VOICE_RPC.headers.signature]: sign(secret, { direction: "request", method, timestamp, nonce, bodySha256: sha256(body) }) };
  };
  function answered(method: string, nonce: string, status: number, text: string, timestamp: unknown, signature: unknown) {
    const signed = typeof timestamp === "string" && signature === sign(secret, { direction: "response", method, timestamp, nonce, bodySha256: sha256(text) });
    const body = JSON.parse(text);
    if (status !== 200) throw new RpcRefused(status, body.error?.code, body.error?.message, signed);
    if (!signed) throw new Error("The answer is not signed by the service.");
    return body;
  }
  return {
    headers,
    async call<M extends CallVoiceRpcMethod>(method: M, request: CallVoiceRpc[M]["request"]): Promise<CallVoiceRpc[M]["response"]> {
      const body = JSON.stringify(request), signedHeaders = headers(method, body);
      const response = await fetch(`${url}/${callVoiceRoutes.rpc(method)}`, { method: "POST", body, headers: { "content-type": "application/json", ...signedHeaders } });
      return answered(method, signedHeaders[CALL_VOICE_RPC.headers.nonce], response.status, await response.text(), response.headers.get(CALL_VOICE_RPC.headers.timestamp), response.headers.get(CALL_VOICE_RPC.headers.signature));
    },
    /** Opens a session with a track of one participant, started with what an exit would say. */
    async track(sessionId: string, trackId: string, options: { format?: "opus" | "pcm16"; level?: boolean; ssrc?: number; srtp?: MediaSrtpParameters } = {}) {
      const added = await this.call("track.add", { operationId: randomUUID(), sessionId, trackId, participant: "participant-" + trackId, format: options.format ?? "opus" });
      await this.call("track.start", { sessionId, trackId, rtpParameters: exitParameters(options), ...(options.srtp ? { srtp: options.srtp } : {}) });
      return added;
    },
    /**
     * Opens a session's stream with its holder's fence, as a WebSocket client written out here, so that a refusal's
     * status and body can be read. `address` says another fence or session than was signed, for a test of that.
     */
    stream(sessionId: string, fence: number, address?: { sessionId?: string; fence?: number }, unsigned = false, given?: Record<string, string>): Promise<StandInStream> {
      const signedHeaders = given ?? (unsigned ? {} : headers(CALL_VOICE_STREAM_METHOD, voiceStreamSigned(sessionId, fence)));
      const path = "/" + callVoiceRoutes.stream(address?.sessionId ?? sessionId, address?.fence ?? fence);
      return new Promise((resolve, reject) => {
        const request = httpRequest(url + path, { headers: { connection: "Upgrade", upgrade: "websocket", "sec-websocket-version": "13", "sec-websocket-key": randomBytes(16).toString("base64"), ...signedHeaders } });
        request.on("error", reject);
        request.on("response", (response) => {
          const parts: Buffer[] = [];
          response.on("data", (chunk: Buffer) => parts.push(chunk));
          response.on("end", () => {
            const nonce = (signedHeaders as Record<string, string>)[CALL_VOICE_RPC.headers.nonce] ?? "";
            try { answered(CALL_VOICE_STREAM_METHOD, nonce, response.statusCode ?? 0, Buffer.concat(parts).toString("utf8"), response.headers[CALL_VOICE_RPC.headers.timestamp], response.headers[CALL_VOICE_RPC.headers.signature]); }
            catch (error) { return reject(error); }
            reject(new Error("The service answered without upgrading."));
          });
        });
        request.on("upgrade", (_response, socket, head) => resolve(clientStream(socket, head)));
        request.end();
      });
    },
  };
}

/** The client's side of a WebSocket on an upgraded connection: frames masked on the way out, as a client's are. */
function clientStream(socket: Duplex, head: Buffer): StandInStream {
  const waiting = new Set<() => void>();
  let close!: (value: { code: number; reason: string }) => void;
  let received: { code: number; reason: string } | undefined;
  const write = (opcode: number, payload: Uint8Array) => {
    if (!socket.writable) return;
    const length = payload.byteLength, mask = randomBytes(4);
    const start = Buffer.alloc(length < 126 ? 2 : length < 65_536 ? 4 : 10);
    start[0] = 0x80 | opcode;
    if (length < 126) start[1] = 0x80 | length;
    else if (length < 65_536) { start[1] = 0x80 | 126; start.writeUInt16BE(length, 2); }
    else { start[1] = 0x80 | 127; start.writeBigUInt64BE(BigInt(length), 2); }
    const masked = Buffer.from(payload);
    for (let index = 0; index < masked.length; index++) masked[index] ^= mask[index & 3];
    socket.write(Buffer.concat([start, mask, masked]));
  };
  const stream: StandInStream = {
    frames: [], messages: [],
    closed: new Promise((resolve) => { close = resolve; }),
    sendText: (message) => write(0x1, Buffer.from(typeof message === "string" ? message : JSON.stringify(message))),
    sendFrame: (frame) => write(0x2, frame instanceof Uint8Array ? frame : encodeVoiceFrame(frame)),
    until(condition, withinMs = 3000) {
      return new Promise((resolve, reject) => {
        const check = () => { if (!condition(stream)) return; waiting.delete(check); clearTimeout(timer); resolve(); };
        const timer = setTimeout(() => { waiting.delete(check); reject(new Error(`The stream did not get there in ${withinMs} ms: ${JSON.stringify(stream.messages)} and ${stream.frames.length} frames.`)); }, withinMs);
        waiting.add(check);
        check();
      });
    },
    end: () => socket.destroy(),
  };
  let pending = Buffer.alloc(0);
  const read = (chunk: Buffer) => {
    pending = Buffer.concat([pending, chunk]);
    while (pending.length >= 2) {
      let length = pending[1] & 0x7f, offset = 2;
      if (length === 126) { if (pending.length < 4) return; length = pending.readUInt16BE(2); offset = 4; }
      else if (length === 127) { if (pending.length < 10) return; length = Number(pending.readBigUInt64BE(2)); offset = 10; }
      if (pending.length < offset + length) return;
      const opcode = pending[0] & 0x0f, payload = Buffer.from(pending.subarray(offset, offset + length));
      pending = pending.subarray(offset + length);
      if (opcode === 0x1) { const message = readVoiceStreamMessage(payload.toString("utf8")); if ("message" in message) stream.messages.push(message.message); }
      else if (opcode === 0x2) { const frame = decodeVoiceFrame(payload); if ("frame" in frame) stream.frames.push(frame.frame); }
      else if (opcode === 0x8) received = { code: payload.length >= 2 ? payload.readUInt16BE(0) : 1005, reason: payload.subarray(2).toString("utf8") };
      for (const check of [...waiting]) check();
    }
  };
  socket.on("data", read);
  socket.on("error", () => socket.destroy());
  socket.on("close", () => close(received ?? { code: 1006, reason: "" }));
  if (head.length) read(head);
  return stream;
}
