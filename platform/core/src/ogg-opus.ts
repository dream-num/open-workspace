import { opusPacketMs } from "./call-voice-service.ts";

/*
 * Opus packets in Ogg pages (RFC 7845, RFC 3533), written and read without decoding (MA2, MA3;
 * docs/design/agent-host.md, section 3). A call carries Opus packets and a speech engine takes or gives a file: an
 * utterance heard in a call is wrapped in pages here and handed to `ModelService.transcribe` as it is, and speech
 * that comes back as Ogg Opus is unwrapped here into the packets a call plays. It is in the core because the modules
 * that hear, the models module that checks what it is handed, and the one that speaks all need it, and none imports
 * another; it is the workspace's own because the main install decodes no audio and gains no dependency for a
 * container.
 *
 * - A stream is one logical bitstream: the identification header on a page of its own, the comment header on the
 *   next, then the packets. The writer keeps each packet whole on one page.
 * - A page's granule position is the count of samples at 48 kHz up to the end of its last packet, whatever rate the
 *   speaker was encoded at, and each packet's first byte says how long it lasts. So a stream's duration is known
 *   from its bytes alone.
 * - The reader checks every page's checksum and their order, and puts together a packet that goes on over pages,
 *   which this writer never makes and other writers do.
 */

const CAPTURE = [0x4f, 0x67, 0x67, 0x53];
const HEAD = "OpusHead", TAGS = "OpusTags";
/** The longest stream the reader takes: what a provider's transcription API accepts as one file. */
export const OGG_OPUS_MAX_BYTES = 25_000_000;
/** How many packets the writer puts on a page: a second of the usual 20 ms. */
const PAGE_PACKETS = 50;
const SAMPLES_PER_MS = 48;

/** Ogg's checksum: CRC-32 with the polynomial 0x04c11db7, not reflected, starting from 0. */
const crcTable = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index++) {
    let value = index << 24;
    for (let bit = 0; bit < 8; bit++) value = value & 0x80000000 ? (value << 1) ^ 0x04c11db7 : value << 1;
    table[index] = value >>> 0;
  }
  return table;
})();
/** A page's checksum, counted with the four bytes that hold it as zeros, so that a page is checked where it lies. */
function crc(bytes: Uint8Array, start = 0, end = bytes.byteLength): number {
  let value = 0;
  for (let index = start; index < end; index++) {
    const byte = index >= start + 22 && index < start + 26 ? 0 : bytes[index];
    value = ((value << 8) ^ crcTable[((value >>> 24) ^ byte) & 0xff]) >>> 0;
  }
  return value;
}
const ascii = (text: string) => Uint8Array.from(text, (character) => character.charCodeAt(0));

function page(serial: number, sequence: number, flags: number, granule: number, packets: Uint8Array[]): Uint8Array {
  const lacing: number[] = [];
  for (const packet of packets) {
    for (let left = packet.byteLength; left >= 255; left -= 255) lacing.push(255);
    lacing.push(packet.byteLength % 255);
  }
  const body = packets.reduce((sum, packet) => sum + packet.byteLength, 0);
  const bytes = new Uint8Array(27 + lacing.length + body);
  const view = new DataView(bytes.buffer);
  bytes.set(CAPTURE);
  bytes[5] = flags;
  view.setBigUint64(6, BigInt(granule), true);
  view.setUint32(14, serial, true);
  view.setUint32(18, sequence, true);
  bytes[26] = lacing.length;
  bytes.set(lacing, 27);
  let at = 27 + lacing.length;
  for (const packet of packets) { bytes.set(packet, at); at += packet.byteLength; }
  view.setUint32(22, crc(bytes), true);
  return bytes;
}

/**
 * Wraps Opus packets, in their order, as an Ogg Opus stream, and says how long they last. Nothing is skipped at the
 * start: a call's packets are taken from the middle of a stream, and what comes before a voice is already silence.
 */
export function writeOggOpus(packets: readonly Uint8Array[], options: { serial?: number; vendor?: string } = {}): { bytes: Uint8Array; durationMs: number } {
  if (!packets.length) throw new RangeError("An Ogg Opus stream holds at least one packet.");
  const serial = (options.serial ?? 1) >>> 0;
  // The first packet's own first byte says whether it is stereo; a decoder plays either as either.
  const channels = packets[0][0] & 0x04 ? 2 : 1;
  const head = new Uint8Array(19);
  head.set(ascii(HEAD));
  head[8] = 1;
  head[9] = channels;
  new DataView(head.buffer).setUint32(12, 48_000, true);
  const vendor = ascii(options.vendor ?? "open-workspace");
  const tags = new Uint8Array(8 + 4 + vendor.byteLength + 4);
  tags.set(ascii(TAGS));
  new DataView(tags.buffer).setUint32(8, vendor.byteLength, true);
  tags.set(vendor, 12);

  const pages = [page(serial, 0, 0x02, 0, [head]), page(serial, 1, 0, 0, [tags])];
  let samples = 0, onPage: Uint8Array[] = [], segments = 0;
  const flush = (last: boolean) => { pages.push(page(serial, pages.length, last ? 0x04 : 0, samples, onPage)); onPage = []; segments = 0; };
  packets.forEach((packet, index) => {
    const ms = opusPacketMs(packet);
    if (ms === undefined) throw new RangeError("Packet " + index + " is no Opus packet.");
    const needs = Math.floor(packet.byteLength / 255) + 1;
    if (needs > 255) throw new RangeError("Packet " + index + " is longer than a page holds.");
    if (onPage.length && (onPage.length >= PAGE_PACKETS || segments + needs > 255)) flush(false);
    onPage.push(packet);
    segments += needs;
    samples += ms * SAMPLES_PER_MS;
  });
  flush(true);
  const bytes = new Uint8Array(pages.reduce((sum, each) => sum + each.byteLength, 0));
  let at = 0;
  for (const each of pages) { bytes.set(each, at); at += each.byteLength; }
  return { bytes, durationMs: samples / SAMPLES_PER_MS };
}

export interface OggOpusStream {
  channels: number;
  /** Samples at 48 kHz a player drops from the start. */
  preSkip: number;
  /** The Opus packets, each a view on the stream's bytes where it lay on one page. */
  packets: Uint8Array[];
  /** How long the packets last by their own first bytes, less what is skipped at the start, and no more than the last page's position allows. */
  durationMs: number;
}

/**
 * The most one Opus packet holds: 48 frames of the longest code, 1275 bytes each (RFC 6716, section 3.2.5). A packet
 * that goes on over pages longer than this is no Opus packet.
 */
const OPUS_PACKET_MAX_BYTES = 48 * 1275;
/**
 * The longest stream `readOggOpus` takes, whatever its caller asks: half an hour, the most an administrator may set
 * for one live utterance (`models.live.maxSeconds`). A caller that forgets a bound still has this one.
 */
export const OGG_OPUS_MAX_DURATION_MS = 30 * 60_000;
const longer = (ms: number) => `The stream lasts longer than ${ms / 1000} second${ms === 1000 ? "" : "s"}.`;

/**
 * Reads an Ogg Opus stream: its packets and its duration, or what is wrong with it in words. Nothing is decoded. Each
 * packet is checked as it is put together, and the reading stops at the first that is wrong, or once the packets last
 * longer than `maxDurationMs`, or than `OGG_OPUS_MAX_DURATION_MS` without it or past it: what a caller will not take
 * is not read to its end.
 */
export function readOggOpus(bytes: Uint8Array, options: { maxDurationMs?: number } = {}): OggOpusStream | { problem: string } {
  if (bytes.byteLength > OGG_OPUS_MAX_BYTES) return { problem: "An Ogg Opus stream holds at most " + OGG_OPUS_MAX_BYTES + " bytes." };
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const named = (packet: Uint8Array, name: string) => packet.byteLength >= 8 && ascii(name).every((byte, index) => packet[index] === byte);
  const audio: Uint8Array[] = [];
  let head: Uint8Array | undefined, tags = false, channels = 0, preSkip = 0, samples = 0;
  // The samples past which the stream is longer than the caller takes, with room for what a player skips at the start.
  const ceiling = Math.min(options.maxDurationMs ?? OGG_OPUS_MAX_DURATION_MS, OGG_OPUS_MAX_DURATION_MS);
  const most = ceiling * SAMPLES_PER_MS + 0xffff;
  /** Takes one packet in its place: the identification header, the comment header, then audio. A problem ends the reading. */
  function take(packet: Uint8Array): string | undefined {
    if (!head) {
      if (!named(packet, HEAD) || packet.byteLength < 19 || packet[8] >> 4 !== 0) return "The stream starts with an OpusHead of version 1.";
      channels = packet[9];
      preSkip = new DataView(packet.buffer, packet.byteOffset, packet.byteLength).getUint16(10, true);
      if (channels < 1 || channels > 2 || packet[18] !== 0) return "The stream holds one or two channels in one Opus stream.";
      head = packet;
      return undefined;
    }
    if (!tags) { tags = true; return named(packet, TAGS) ? undefined : "An OpusTags packet follows the OpusHead."; }
    const ms = opusPacketMs(packet);
    if (ms === undefined) return "The stream holds bytes that are no Opus packet.";
    samples += ms * SAMPLES_PER_MS;
    if (samples > most) return longer(ceiling);
    audio.push(packet);
    return undefined;
  }
  let at = 0, serial: number | undefined, sequence = 0, granule = 0n, ended = false;
  let pending: Uint8Array[] = [], pendingBytes = 0;
  while (at < bytes.byteLength) {
    if (ended) return { problem: "Bytes follow the stream's last page." };
    if (at + 27 > bytes.byteLength || CAPTURE.some((byte, index) => bytes[at + index] !== byte) || bytes[at + 4] !== 0) return { problem: "An Ogg page starts with OggS and version 0." };
    const flags = bytes[at + 5], count = bytes[at + 26], table = at + 27;
    if (table + count > bytes.byteLength) return { problem: "An Ogg page is cut short." };
    let body = 0;
    for (let index = 0; index < count; index++) body += bytes[table + index];
    const end = table + count + body;
    if (end > bytes.byteLength) return { problem: "An Ogg page is cut short." };
    if (crc(bytes, at, end) !== view.getUint32(at + 22, true)) return { problem: "An Ogg page's checksum is wrong." };
    const pageSerial = view.getUint32(at + 14, true);
    if (serial === undefined) {
      if (!(flags & 0x02)) return { problem: "The first page begins the stream." };
      serial = pageSerial;
    } else if (pageSerial !== serial || flags & 0x02) {
      return { problem: "One stream is read, not several." };
    }
    if (view.getUint32(at + 18, true) !== sequence++) return { problem: "A page of the stream is missing." };
    if (!!(flags & 0x01) !== pending.length > 0) return { problem: "A packet that goes on over pages is broken." };
    const position = view.getBigUint64(at + 6, true);
    if (position !== 0xffffffffffffffffn) granule = position;
    let offset = table + count, start = offset;
    for (let index = 0; index < count; index++) {
      const length = bytes[table + index];
      offset += length;
      if (length === 255) continue;
      const part = bytes.subarray(start, offset);
      let packet = part;
      if (pending.length) {
        pending.push(part);
        packet = new Uint8Array(pendingBytes + part.byteLength);
        let to = 0;
        for (const each of pending) { packet.set(each, to); to += each.byteLength; }
        pending = [];
        pendingBytes = 0;
      }
      // A header may be longer than an Opus packet; audio may not.
      if (head && tags && packet.byteLength > OPUS_PACKET_MAX_BYTES) return { problem: "The stream holds bytes that are no Opus packet." };
      const problem = take(packet);
      if (problem) return { problem };
      start = offset;
    }
    if (start < offset) {
      pending.push(bytes.subarray(start, offset));
      pendingBytes += offset - start;
      if (head && tags && pendingBytes > OPUS_PACKET_MAX_BYTES) return { problem: "The stream holds bytes that are no Opus packet." };
    }
    ended = (flags & 0x04) !== 0;
    at = end;
  }
  if (pending.length) return { problem: "The stream ends in the middle of a packet." };
  if (!head) return { problem: "The stream starts with an OpusHead of version 1." };
  if (!tags) return { problem: "An OpusTags packet follows the OpusHead." };
  if (!audio.length || samples <= preSkip) return { problem: "The stream holds no audio." };
  // The last page may say that the stream ends before its last packet does: what is past its position is not played.
  const played = Math.min(samples, granule > 0n && granule < BigInt(samples) ? Number(granule) : samples) - preSkip;
  if (played <= 0) return { problem: "The stream holds no audio." };
  if (played / SAMPLES_PER_MS > ceiling) return { problem: longer(ceiling) };
  return { channels, preSkip, packets: audio, durationMs: played / SAMPLES_PER_MS };
}
