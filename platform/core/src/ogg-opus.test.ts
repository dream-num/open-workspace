import assert from "node:assert/strict";
import { test } from "node:test";
import { OPUS_SILENCE } from "./call-voice-service.ts";
import { OGG_OPUS_MAX_BYTES, OGG_OPUS_MAX_DURATION_MS, readOggOpus, writeOggOpus } from "./ogg-opus.ts";

const silence = new Uint8Array(OPUS_SILENCE);
/** A packet of 20 ms with `length` bytes: a valid first byte, then anything. */
const packet = (length: number, stereo = false) => { const bytes = new Uint8Array(length).fill(0x5a); bytes[0] = stereo ? 0xfc : 0xf8; return bytes; };
const problem = (bytes: Uint8Array | { problem: string } | object) => { const read = bytes instanceof Uint8Array ? readOggOpus(bytes) : bytes; return "problem" in read ? read.problem as string : undefined; };

test("Opus packets are wrapped in Ogg pages and read back as they were, with the duration their first bytes add up to", () => {
  // Packets of every awkward length: one byte, exactly one and two lacing values' worth, and longer than a datagram.
  const packets = [silence, packet(1), packet(254), packet(255), packet(256), packet(510), packet(1275), ...Array.from({ length: 120 }, (_, index) => packet(3 + index % 7))];
  const { bytes, durationMs } = writeOggOpus(packets, { serial: 0xcafe });
  assert.equal(durationMs, packets.length * 20);
  const read = readOggOpus(bytes);
  assert.ok(!("problem" in read), "problem" in read ? read.problem : "");
  assert.deepEqual({ channels: read.channels, preSkip: read.preSkip, durationMs: read.durationMs }, { channels: 1, preSkip: 0, durationMs });
  assert.deepEqual(read.packets.map((each) => [...each]), packets.map((each) => [...each]));
  // The pages a player looks for: the two headers alone on theirs, the first marked as the beginning, the last as the end.
  const pages = [...Buffer.from(bytes).toString("latin1").matchAll(/OggS/g)].map((match) => match.index);
  assert.equal(pages.length, 2 + Math.ceil(packets.length / 50));
  assert.deepEqual(pages.map((at) => bytes[at + 5]), [0x02, 0, 0, 0, 0x04]);
  assert.equal(Buffer.from(bytes).readBigUInt64LE(pages.at(-1)! + 6), BigInt(packets.length * 960));
  assert.equal(writeOggOpus([packet(3, true)]).bytes[28 + 9], 2, "a stereo packet makes a stereo stream");
  assert.equal(writeOggOpus([new Uint8Array([0x00, 1]), new Uint8Array([0xe0, 1])]).durationMs, 12.5, "packets of 10 and of 2.5 ms");
  assert.throws(() => writeOggOpus([]), RangeError);
  assert.throws(() => writeOggOpus([new Uint8Array(0)]), RangeError);
  assert.throws(() => writeOggOpus([new Uint8Array([0xfb, 0])]), RangeError, "a packet that announces no frame");
});

test("a stream another muxer wrote is read: FFmpeg's, with its skipped samples and a packet that goes on over pages", () => {
  // 120 ms of mono silence as libavformat writes it, the file the recorder's tests use.
  const recorded = Buffer.from("T2dnUwACAAAAAAAAAADoUpjmAAAAADbUWz8BE09wdXNIZWFkAQE4AYC7AAAAAABPZ2dTAAAAAAAAAAAAAOhSmOYBAAAArdm46gE9T3B1c1RhZ3MMAAAATGF2ZjYxLjcuMTAwAQAAAB0AAABlbmNvZGVyPUxhdmM2MS4xOS4xMDEgbGlib3B1c09nZ1MABLgXAAAAAAAA6FKY5gIAAADNDswsBwMDAwMDAwP4//74//74//74//74//74//74//4=", "base64");
  const read = readOggOpus(recorded);
  assert.ok(!("problem" in read), "problem" in read ? read.problem : "");
  assert.deepEqual({ channels: read.channels, preSkip: read.preSkip, packets: read.packets.length, durationMs: read.durationMs }, { channels: 1, preSkip: 312, packets: 7, durationMs: 120 },
    "seven packets of 20 ms, of which the first 312 samples and what is past the last page's position are not played");
  assert.deepEqual(read.packets.map((each) => [...each]), Array.from({ length: 7 }, () => OPUS_SILENCE));

  // The same stream with its last page split in two in the middle of a packet, as a writer with small pages does.
  const { bytes } = writeOggOpus([packet(300), packet(40)]);
  const last = Buffer.from(bytes).lastIndexOf("OggS");
  const crcOf = (page: Buffer) => {
    page.fill(0, 22, 26);
    let value = 0;
    for (const byte of page) { value ^= byte << 24; for (let bit = 0; bit < 8; bit++) value = value & 0x80000000 ? (value << 1) ^ 0x04c11db7 : value << 1; }
    page.writeUInt32LE(value >>> 0, 22);
    return page;
  };
  const header = (flags: number, sequence: number, granule: bigint, lacing: number[]) => {
    const page = Buffer.alloc(27 + lacing.length);
    Buffer.from(bytes.subarray(last, last + 27)).copy(page);
    page[5] = flags; page.writeBigUInt64LE(granule, 6); page.writeUInt32LE(sequence, 18); page[26] = lacing.length; Buffer.from(lacing).copy(page, 27);
    return page;
  };
  const body = Buffer.from(bytes.subarray(last + 27 + 3));
  const split = Buffer.concat([
    Buffer.from(bytes.subarray(0, last)),
    crcOf(Buffer.concat([header(0, 2, 0xffffffffffffffffn, [255]), body.subarray(0, 255)])),
    crcOf(Buffer.concat([header(0x01 | 0x04, 3, 1920n, [45, 40]), body.subarray(255)])),
  ]);
  const joined = readOggOpus(split);
  assert.ok(!("problem" in joined), "problem" in joined ? joined.problem : "");
  assert.deepEqual(joined.packets.map((each) => each.byteLength), [300, 40]);
  assert.equal(joined.durationMs, 40);
  // A last page that ends the stream before its last packet does: what is past its position is not played.
  const trimmed = Buffer.from(bytes);
  trimmed.writeBigUInt64LE(1200n, last + 6);
  crcOf(trimmed.subarray(last));
  assert.equal((readOggOpus(trimmed) as { durationMs: number }).durationMs, 25);
});

test("what is not one whole Ogg Opus stream is refused, with the reason", () => {
  const { bytes } = writeOggOpus([silence, silence, silence]);
  const changed = (change: (copy: Buffer) => void) => { const copy = Buffer.from(bytes); change(copy); return copy; };
  assert.match(problem(new Uint8Array(0)) ?? "", /OpusHead/);
  assert.match(problem(Buffer.from("RIFF0000WAVEfmt ")) ?? "", /OggS/);
  assert.match(problem(bytes.subarray(0, bytes.byteLength - 1)) ?? "", /cut short/);
  assert.match(problem(changed((copy) => { copy[copy.length - 1] ^= 1; })) ?? "", /checksum/);
  assert.match(problem(changed((copy) => { copy[40] ^= 1; })) ?? "", /checksum/, "a header changed on the way");
  assert.match(problem(Buffer.concat([bytes, bytes])) ?? "", /follow/);
  assert.match(problem(bytes.subarray(47)) ?? "", /begins/, "without its first page");
  const second = Buffer.from(bytes).indexOf("OggS", 4), third = Buffer.from(bytes).indexOf("OggS", second + 4);
  assert.match(problem(Buffer.concat([bytes.subarray(0, second), bytes.subarray(third)])) ?? "", /missing/);
  assert.match(problem(bytes.subarray(0, third)) ?? "", /no audio/);
  assert.match(problem(new Uint8Array(OGG_OPUS_MAX_BYTES + 1)) ?? "", /at most/);
  // A stream of another codec in the same container.
  const vorbis = writeOggOpus([silence]).bytes.slice();
  vorbis.set(Buffer.from("VorbHead"), 28);
  assert.match(problem(vorbis) ?? "", /checksum|OpusHead/);
});

test("a stream is read only as far as its caller takes it: the first packet that is wrong or past the duration given stops the reading", () => {
  // Two hours of one-byte packets of 20 ms each: 360,000 packets, read no further than half an hour.
  const long = writeOggOpus(Array.from({ length: 360_000 }, () => new Uint8Array([0xf8]))).bytes;
  const started = performance.now();
  assert.match(problem(readOggOpus(long, { maxDurationMs: 30 * 60_000 }) as never) ?? "", /longer than 1800 seconds/);
  assert.ok(performance.now() - started < 2000, "refused without reading the rest");
  const half = readOggOpus(writeOggOpus(Array.from({ length: 90_000 }, () => new Uint8Array([0xf8]))).bytes, { maxDurationMs: 30 * 60_000 });
  assert.ok(!("problem" in half) && half.durationMs === 1_800_000, "exactly the duration given is taken");
  // A caller that gives no bound, or one past it, still has the ceiling: half an hour (OGG_OPUS_MAX_DURATION_MS).
  assert.equal(OGG_OPUS_MAX_DURATION_MS, 1_800_000);
  assert.match(problem(readOggOpus(long) as never) ?? "", /longer than 1800 seconds/);
  assert.match(problem(readOggOpus(long, { maxDurationMs: 3 * 60 * 60_000 }) as never) ?? "", /longer than 1800 seconds/);
  assert.ok(!("problem" in readOggOpus(writeOggOpus(Array.from({ length: 90_000 }, () => new Uint8Array([0xf8]))).bytes)));

  // The third audio packet announces no frame: the reading stops there.
  const stream = Buffer.from(writeOggOpus([silence, silence, new Uint8Array([0xf8, 0x00]), silence]).bytes);
  const last = stream.lastIndexOf("OggS");
  const at = last + 27 + stream[last + 26] + 3 + 3;
  assert.deepEqual([...stream.subarray(at, at + 2)], [0xf8, 0x00]);
  stream[at] = 0xfb;
  stream.writeUInt32LE(0, last + 22);
  let value = 0;
  for (const byte of stream.subarray(last)) { value ^= byte << 24; for (let bit = 0; bit < 8; bit++) value = value & 0x80000000 ? (value << 1) ^ 0x04c11db7 : value << 1; }
  stream.writeUInt32LE(value >>> 0, last + 22);
  assert.match(problem(stream) ?? "", /no Opus packet/);
});
