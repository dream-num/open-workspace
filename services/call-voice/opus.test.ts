import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { test } from "node:test";
import { OPUS_SILENCE, opusPacketMs } from "@open-workspace/core/call-voice-service";
import { opusCodec } from "./codec.ts";
import { pcmLevel } from "./rtp.ts";
import { createCallVoice } from "./registry.ts";
import { serveCallVoice } from "./server.ts";
import { standInExit, standInWorkspace } from "./testing.ts";

/*
 * The service on libopus itself: skipped where the addon was not built for the platform, as mediasoup.test.ts is
 * where its worker was not fetched. The tone is encoded here with the same library, so that the test needs no file.
 */

const codec = opusCodec();
const skip = codec ? false : "the Opus addon is not built for this platform";

/** 20 ms packets of a 440 Hz tone at a quarter of full scale, mono at 48 kHz, as a browser would send speech. */
function tone(packets: number): Uint8Array[] {
  const { OpusEncoder } = createRequire(import.meta.url)("@discordjs/opus") as { OpusEncoder: new (rate: number, channels: number) => { encode(pcm: Buffer): Buffer } };
  const encoder = new OpusEncoder(48_000, 1);
  return Array.from({ length: packets }, (_, packet) => {
    const pcm = Buffer.alloc(960 * 2);
    for (let index = 0; index < 960; index++) pcm.writeInt16LE(Math.round(8192 * Math.sin(2 * Math.PI * 440 * (packet * 960 + index) / 48_000)), index * 2);
    return encoder.encode(pcm);
  });
}

test("libopus decodes a call's Opus to 16-bit PCM at 16 kHz mono: silence stays silence and a tone keeps its loudness", { skip }, () => {
  const decoder = codec!.decoder();
  const silence = decoder.decode(new Uint8Array(OPUS_SILENCE));
  assert.equal(silence.byteLength, 640, "20 ms at 16 kHz, 16 bits");
  assert.equal(pcmLevel(silence), 127);
  const packets = tone(10);
  assert.ok(packets.every((packet) => opusPacketMs(packet) === 20));
  const levels = packets.map((packet) => pcmLevel(decoder.decode(packet)));
  // A sine at a quarter of full scale is 15 dB under it; the first frames are the codec finding its way in.
  for (const level of levels.slice(3)) assert.ok(level >= 13 && level <= 17, `a level of ${level}`);
  // A packet that announces frames and holds none is no packet: refused, not guessed at.
  assert.equal(opusPacketMs(new Uint8Array([0xfb, 0])), undefined);
  assert.throws(() => decoder.decode(new Uint8Array([0xfb, 0])));
  assert.match(codec!.name, /libopus/);
});

test("a track whose sender writes no level is heard as PCM: silence is not sent on and a tone is, measured after decoding", { skip }, async (context) => {
  const secret = randomBytes(32).toString("hex"), first = 20_000 + Math.floor(Math.random() * 30_000);
  const service = createCallVoice({ codec, nodeId: "voice-a", receiveIp: "127.0.0.1", ports: [first, first + 99], capacity: { sessions: 1, tracks: 1 } });
  const app = serveCallVoice({ service, secret });
  const workspace = standInWorkspace("http://127.0.0.1:" + await app.listen(0, "127.0.0.1"), secret);
  context.after(() => app.close());
  assert.deepEqual((await workspace.call("node.describe", {})).hears, ["opus", "pcm16"]);
  await workspace.call("session.open", { operationId: randomUUID(), sessionId: "s1", workspace: "acme", callId: "call-1", epoch: 1 });
  const { target } = await workspace.track("s1", "t1", { format: "pcm16", level: false });
  const stream = await workspace.stream("s1", 1);
  const exit = standInExit(target);
  context.after(() => { stream.end(); return exit.close(); });
  await exit.send(10, undefined);
  for (const packet of tone(10)) await exit.dispatch(exit.next(undefined, packet));
  await stream.until(({ frames }) => frames.length >= 14);
  assert.deepEqual(stream.messages, [{ type: "voice", track: 1, speaking: true, atMs: 200 }]);
  assert.deepEqual(stream.frames.slice(0, 4).map((frame) => [frame.voice, frame.level, frame.payload.byteLength]), Array.from({ length: 4 }, () => [false, 127, 640]));
  for (const frame of stream.frames.slice(4)) {
    assert.deepEqual([frame.format, frame.voice, frame.payload.byteLength], ["pcm16", true, 640]);
    assert.equal(frame.level, pcmLevel(frame.payload));
  }
});
