import assert from "node:assert/strict";
import { test } from "node:test";
import {
  AGENT_VOICE_RPC, agentVoiceErrors, agentVoiceRoutes, agentVoiceRpcMethods, agentVoiceSigningText, agentVoiceStatus, decodeVoiceFrame, encodeVoiceFrame,
  mediaEntryMethods, OPUS_SILENCE, opusPacketMs, readVoiceStreamMessage, VOICE_FRAME_HEADER, type VoiceFrame,
} from "./agent-voice-service.ts";
import { mediaRpcMethods, mediaRpcSigningText } from "./media-service.ts";
import { recorderRpcSigningText } from "./recorder-service.ts";

const part = { direction: "request" as const, method: "session.open", timestamp: "1", nonce: "n", bodySha256: "0".repeat(64) };

test("a request signed for the call voice service is no request of the media service or the recorder", () => {
  const texts = new Set([agentVoiceSigningText(part), mediaRpcSigningText(part), recorderRpcSigningText(part)]);
  assert.equal(texts.size, 3);
  assert.notEqual(agentVoiceSigningText(part), agentVoiceSigningText({ ...part, direction: "response" }));
});

test("every method is listed once, every error has its status, and an entry's methods are not yet the media service's", () => {
  assert.equal(new Set(agentVoiceRpcMethods).size, agentVoiceRpcMethods.length);
  for (const code of agentVoiceErrors) assert.ok(agentVoiceStatus[code] >= 400, code);
  assert.equal(agentVoiceStatus.stale_fence, 409);
  for (const method of mediaEntryMethods) assert.equal((mediaRpcMethods as readonly string[]).includes(method), false, method);
  assert.equal(agentVoiceRoutes.stream("s/1", 7), "sessions/s%2F1/stream?fence=7");
});

test("an audio frame is read back as it was written, with its level and its voice flag (MA2)", () => {
  const heard: VoiceFrame = { direction: "heard", format: "opus", stream: 3, sequence: 70_000, timestamp: 4_000_000_000, level: 42, voice: true, payload: Uint8Array.from(OPUS_SILENCE) };
  const read = decodeVoiceFrame(encodeVoiceFrame(heard));
  assert.ok("frame" in read);
  assert.deepEqual({ ...read.frame, payload: [...read.frame.payload] }, { ...heard, payload: [...OPUS_SILENCE] });
  const say = decodeVoiceFrame(encodeVoiceFrame({ direction: "say", format: "pcm16", stream: 1, sequence: 0, timestamp: 0, voice: false, payload: new Uint8Array(640) }));
  assert.ok("frame" in say);
  assert.equal(say.frame.level, undefined, "a sender that gave no level is told apart from silence");
  assert.equal(say.frame.payload.byteLength, 640);
});

test("a frame that is too short, too long or not what it says is refused in words", () => {
  assert.ok("problem" in decodeVoiceFrame(new Uint8Array(VOICE_FRAME_HEADER - 1)));
  const frame = encodeVoiceFrame({ direction: "heard", format: "pcm16", stream: 0, sequence: 0, timestamp: 0, voice: false, payload: new Uint8Array(4) });
  assert.ok("problem" in decodeVoiceFrame(frame.subarray(0, frame.byteLength - 1)), "PCM of an odd length");
  assert.ok("problem" in decodeVoiceFrame(Uint8Array.from([9, ...frame.subarray(1)])));
  assert.ok("problem" in decodeVoiceFrame(Uint8Array.from([...frame.subarray(0, 1), 9, ...frame.subarray(2)])));
  assert.throws(() => encodeVoiceFrame({ direction: "say", format: "opus", stream: 0, sequence: 0, timestamp: 0, voice: false, payload: new Uint8Array(AGENT_VOICE_RPC.frameBytes + 1) }), RangeError);
  assert.ok("problem" in decodeVoiceFrame(new Uint8Array(VOICE_FRAME_HEADER + AGENT_VOICE_RPC.frameBytes + 2)));
});

test("the stream's text messages are read by their shape, and clearing needs nothing more (MA3)", () => {
  const read = (value: unknown) => readVoiceStreamMessage(JSON.stringify(value));
  assert.deepEqual(read({ type: "voice", track: 2, speaking: true, atMs: 1200 }), { message: { type: "voice", track: 2, speaking: true, atMs: 1200 } });
  assert.deepEqual(read({ type: "played", utterance: 4, playedMs: 860, done: false }), { message: { type: "played", utterance: 4, playedMs: 860, done: false } });
  assert.deepEqual(read({ type: "utterance", utterance: 5, format: "opus", sampleRate: 44100 }), { message: { type: "utterance", utterance: 5, format: "opus" } });
  assert.deepEqual(read({ type: "utterance", utterance: 5, format: "pcm16", sampleRate: 24000 }), { message: { type: "utterance", utterance: 5, format: "pcm16", sampleRate: 24000 } });
  assert.ok("problem" in read({ type: "utterance", utterance: 5, format: "pcm16", sampleRate: 44100 }), "a rate libopus does not code is refused");
  assert.ok("problem" in read({ type: "utterance", utterance: 5, format: "mp3" }));
  assert.deepEqual(read({ type: "clear", extra: 1 }), { message: { type: "clear" } });
  assert.ok("problem" in read({ type: "voice", track: -1, speaking: true, atMs: 0 }));
  assert.ok("problem" in read({ type: "listen" }));
  assert.ok("problem" in readVoiceStreamMessage("not json"));
  assert.ok("problem" in readVoiceStreamMessage("[]"));
});

test("an Opus packet's length is read from its first bytes, without decoding (RFC 6716, section 3.1)", () => {
  assert.equal(opusPacketMs(Uint8Array.from(OPUS_SILENCE)), 20);
  assert.equal(opusPacketMs(Uint8Array.from([0x78, 0])), 20, "configuration 15: hybrid fullband, 20 ms");
  assert.equal(opusPacketMs(Uint8Array.from([0x80, 0])), 2.5, "configuration 16: CELT narrowband, 2.5 ms");
  assert.equal(opusPacketMs(Uint8Array.from([0x18, 0])), 60, "configuration 3: SILK narrowband, 60 ms");
  assert.equal(opusPacketMs(Uint8Array.from([0xf9, 0, 0])), 40, "two frames of equal size");
  assert.equal(opusPacketMs(Uint8Array.from([0xfb, 3, 0])), 60, "three frames, counted in the second byte");
  assert.equal(opusPacketMs(Uint8Array.from([0x1b, 3])), undefined, "three frames of 60 ms are more than a packet holds");
  assert.equal(opusPacketMs(Uint8Array.from([0xfb])), undefined);
  assert.equal(opusPacketMs(Uint8Array.from([0xfb, 0])), undefined);
  assert.equal(opusPacketMs(new Uint8Array(0)), undefined);
});
