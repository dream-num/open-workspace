import assert from "node:assert/strict";
import { test } from "node:test";
import { OPUS_SILENCE, opusPacketMs } from "@open-workspace/core/call-voice-service";
import { reorderBuffer } from "./jitter.ts";
import { audioLevel, audioLevelExtension, isRtcp, pcmLevel, readRtp, sequenceExtender, writeRtp } from "./rtp.ts";

const silence = new Uint8Array(OPUS_SILENCE);

test("an RTP packet is written and read back with its level, in both forms of header extension, with sources and padding", () => {
  const written = writeRtp({ marker: true, payloadType: 111, sequence: 65535, timestamp: 0xfffffff0, ssrc: 0xdeadbeef, extensions: new Map([[1, audioLevelExtension(42, true)], [5, new Uint8Array([1, 2, 3])]]), payload: silence });
  const read = readRtp(written)!;
  assert.deepEqual({ marker: read.marker, payloadType: read.payloadType, sequence: read.sequence, timestamp: read.timestamp, ssrc: read.ssrc }, { marker: true, payloadType: 111, sequence: 65535, timestamp: 0xfffffff0, ssrc: 0xdeadbeef });
  assert.deepEqual(audioLevel(read, 1), { level: 42, voice: true });
  assert.deepEqual([...read.extensions.get(5)!], [1, 2, 3]);
  assert.equal(audioLevel(read, 2), undefined);
  assert.equal(audioLevel(read, undefined), undefined);
  assert.deepEqual([...read.payload], OPUS_SILENCE);
  assert.equal(opusPacketMs(read.payload), 20);

  // The two-byte form, two contributing sources and three bytes of padding, written by hand.
  const two = Buffer.concat([
    Buffer.from([0xb2, 111, 0, 7, 0, 0, 3, 192, 0, 0, 0, 9]), Buffer.alloc(8, 1),
    Buffer.from([0x10, 0x00, 0, 2, 3, 1, 0x80 | 17, 0, 9, 2, 0xaa, 0xbb]), Buffer.from(silence), Buffer.from([0, 0, 3]),
  ]);
  const second = readRtp(two)!;
  assert.deepEqual(audioLevel(second, 3), { level: 17, voice: true });
  assert.deepEqual([...second.extensions.get(9)!], [0xaa, 0xbb]);
  assert.deepEqual([...second.payload], OPUS_SILENCE);
  assert.equal(second.headerBytes, 12 + 8 + 12);

  assert.equal(readRtp(new Uint8Array(11)), undefined, "shorter than a header");
  assert.equal(readRtp(Buffer.from([0x40, 111, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0])), undefined, "not version 2");
  assert.equal(readRtp(Buffer.from([0x90, 111, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xbe, 0xde, 0, 9])), undefined, "an extension longer than the packet");
  assert.equal(readRtp(Buffer.from([0xa0, 111, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 9])), undefined, "padding longer than the packet");
  assert.throws(() => writeRtp({ payloadType: 111, sequence: 0, timestamp: 0, ssrc: 0, extensions: new Map([[15, new Uint8Array(1)]]), payload: silence }), RangeError);
  assert.equal(isRtcp(Buffer.from([0x80, 200, 0, 6])), true, "a sender report");
  assert.equal(isRtcp(written), false);
});

test("the level of PCM is its root mean square against full scale, as RFC 6464 writes it", () => {
  const constant = (value: number) => { const pcm = new Uint8Array(640), view = new DataView(pcm.buffer); for (let index = 0; index < 320; index++) view.setInt16(index * 2, value, true); return pcm; };
  assert.equal(pcmLevel(constant(0)), 127);
  assert.equal(pcmLevel(constant(32767)), 0);
  assert.equal(pcmLevel(constant(-16384)), 6);
  assert.equal(pcmLevel(constant(328)), 40);
  assert.equal(pcmLevel(new Uint8Array(0)), 127);
});

test("a sequence number goes on past its wrap, and one from before the first packet is known as such", () => {
  const extender = sequenceExtender();
  const take = (sequence: number) => { const extended = extender.of(sequence); extender.seen(extended); return extended; };
  assert.equal(take(65534), 65534);
  assert.equal(take(65535), 65535);
  assert.equal(take(1), 65537);
  assert.equal(extender.of(0), 65536, "the one that was overtaken keeps its place");
  assert.equal(extender.of(65530), 65530, "and an older one its own");
  assert.equal(extender.of(40000), 40000, "more than half the numbers ahead is the nearer one behind");
  assert.equal(take(30000), 95536, "less than half ahead is ahead");
  const fresh = sequenceExtender();
  fresh.seen(fresh.of(5));
  assert.ok(fresh.of(65530) < 0);
});

test("the reordering buffer gives packets in the order sent, waits 40 ms for a missing one and then goes on without it", () => {
  const buffer = reorderBuffer<string>(40);
  assert.deepEqual(buffer.push(10, "a", 0), ["a"]);
  assert.deepEqual(buffer.push(12, "c", 20), [], "the one ahead waits for the one before it");
  assert.equal(buffer.nextDue(), 60);
  assert.deepEqual(buffer.push(11, "b", 25), ["b", "c"]);
  assert.deepEqual(buffer.push(11, "b again", 26), [], "a packet that left is not taken again");
  assert.deepEqual(buffer.push(14, "e", 40), []);
  assert.deepEqual(buffer.push(14, "e again", 41), [], "nor one that waits");
  assert.deepEqual(buffer.push(15, "f", 60), []);
  assert.deepEqual(buffer.due(79), []);
  assert.deepEqual(buffer.due(80), ["e", "f"], "13 is given up once 14 waited 40 ms");
  assert.deepEqual(buffer.push(13, "d", 81), [], "and comes too late");
  assert.equal(buffer.nextDue(), undefined);
  assert.deepEqual(buffer.push(16, "g", 82), ["g"]);
  // A sender that jumps far ahead does not fill the buffer: past its capacity the earliest places are given up.
  const small = reorderBuffer<number>(40, 3);
  small.push(0, 0, 0);
  assert.deepEqual([2, 4, 6].flatMap((sequence) => small.push(sequence, sequence, 1)), []);
  assert.deepEqual(small.push(8, 8, 1), [2]);
  assert.equal(small.waiting, 3);
});
