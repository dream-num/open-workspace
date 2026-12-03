/*
 * RTP as a media service's exit sends it (RFC 3550), read without a library: the fixed header, the contributing
 * sources, the header extensions in their one-byte and two-byte forms (RFC 8285) and the padding. The service reads
 * one extension, the audio level a sender writes for each packet (RFC 6464), and never looks into the payload: an
 * Opus packet is forwarded or handed to the codec as it is.
 */

export const AUDIO_LEVEL_URI = "urn:ietf:params:rtp-hdrext:ssrc-audio-level";
/** The RTP clock of Opus, whatever the stream's own bandwidth (RFC 7587). */
export const OPUS_CLOCK = 48_000;

export interface RtpPacket {
  marker: boolean;
  payloadType: number;
  sequence: number;
  timestamp: number;
  ssrc: number;
  /** The header extensions by their id, each a view on the packet. */
  extensions: Map<number, Uint8Array>;
  /** Where the payload starts: what an SRTP cipher leaves in the clear and authenticates. */
  headerBytes: number;
  payload: Uint8Array;
}

/** Whether a datagram on a port that carries both is RTCP: its packet types are 192 to 223 (RFC 5761, section 4). */
export const isRtcp = (bytes: Uint8Array) => bytes.byteLength >= 2 && bytes[1] >= 192 && bytes[1] <= 223;

/** How long an RTP header is, with its sources and its extension, or `undefined` for bytes that are no RTP packet. */
export function rtpHeaderBytes(bytes: Uint8Array): number | undefined {
  if (bytes.byteLength < 12 || bytes[0] >> 6 !== 2) return undefined;
  let offset = 12 + 4 * (bytes[0] & 0x0f);
  if (bytes[0] & 0x10) {
    if (bytes.byteLength < offset + 4) return undefined;
    offset += 4 + 4 * ((bytes[offset + 2] << 8) | bytes[offset + 3]);
  }
  return offset <= bytes.byteLength ? offset : undefined;
}

/** Reads one packet, or answers `undefined` for bytes that are not one. The payload and the extensions are views. */
export function readRtp(bytes: Uint8Array): RtpPacket | undefined {
  const headerBytes = rtpHeaderBytes(bytes);
  if (headerBytes === undefined) return undefined;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let end = bytes.byteLength;
  if (bytes[0] & 0x20) {
    // The last byte says how much padding there is, itself included.
    const padding = bytes[end - 1];
    if (!padding || headerBytes + padding > end) return undefined;
    end -= padding;
  }
  const extensions = new Map<number, Uint8Array>();
  if (bytes[0] & 0x10) {
    const start = 12 + 4 * (bytes[0] & 0x0f);
    const profile = view.getUint16(start);
    let at = start + 4;
    if (profile === 0xbede) {
      while (at < headerBytes) {
        const head = bytes[at];
        if (head === 0) { at++; continue; }
        const id = head >> 4, length = (head & 0x0f) + 1;
        // Id 15 is reserved: what follows it is not read.
        if (id === 15 || at + 1 + length > headerBytes) break;
        extensions.set(id, bytes.subarray(at + 1, at + 1 + length));
        at += 1 + length;
      }
    } else if (profile >> 4 === 0x100) {
      while (at + 1 < headerBytes) {
        const id = bytes[at];
        if (id === 0) { at++; continue; }
        const length = bytes[at + 1];
        if (at + 2 + length > headerBytes) break;
        extensions.set(id, bytes.subarray(at + 2, at + 2 + length));
        at += 2 + length;
      }
    }
  }
  return {
    marker: (bytes[1] & 0x80) !== 0, payloadType: bytes[1] & 0x7f, sequence: view.getUint16(2), timestamp: view.getUint32(4), ssrc: view.getUint32(8),
    extensions, headerBytes, payload: bytes.subarray(headerBytes, end),
  };
}

/** Writes one packet, its extensions in the one-byte form: what the service's voice sends and what a test stands a sender on. */
export function writeRtp(packet: { marker?: boolean; payloadType: number; sequence: number; timestamp: number; ssrc: number; extensions?: Map<number, Uint8Array>; payload: Uint8Array }): Uint8Array {
  const extensions = [...(packet.extensions ?? [])];
  for (const [id, data] of extensions) {
    if (!Number.isInteger(id) || id < 1 || id > 14 || !data.byteLength || data.byteLength > 16) throw new RangeError("A one-byte header extension has an id from 1 to 14 and 1 to 16 bytes.");
  }
  const extensionBytes = extensions.reduce((sum, [, data]) => sum + 1 + data.byteLength, 0);
  const padded = Math.ceil(extensionBytes / 4) * 4;
  const header = 12 + (extensions.length ? 4 + padded : 0);
  const bytes = new Uint8Array(header + packet.payload.byteLength);
  const view = new DataView(bytes.buffer);
  bytes[0] = 0x80 | (extensions.length ? 0x10 : 0);
  bytes[1] = (packet.marker ? 0x80 : 0) | (packet.payloadType & 0x7f);
  view.setUint16(2, packet.sequence & 0xffff);
  view.setUint32(4, packet.timestamp >>> 0);
  view.setUint32(8, packet.ssrc >>> 0);
  if (extensions.length) {
    view.setUint16(12, 0xbede);
    view.setUint16(14, padded / 4);
    let at = 16;
    for (const [id, data] of extensions) {
      bytes[at] = (id << 4) | (data.byteLength - 1);
      bytes.set(data, at + 1);
      at += 1 + data.byteLength;
    }
  }
  bytes.set(packet.payload, header);
  return bytes;
}

/** The audio level a packet carries (RFC 6464): 0, the loudest, to 127, silence, in -dBov, and the sender's own voice flag. */
export function audioLevel(packet: RtpPacket, id: number | undefined): { level: number; voice: boolean } | undefined {
  const data = id === undefined ? undefined : packet.extensions.get(id);
  return data?.byteLength ? { level: data[0] & 0x7f, voice: (data[0] & 0x80) !== 0 } : undefined;
}
export const audioLevelExtension = (level: number, voice = false) => new Uint8Array([(voice ? 0x80 : 0) | (Math.min(127, Math.max(0, Math.round(level))) & 0x7f)]);

/** The level of 16-bit PCM as RFC 6464 writes it: the root mean square against full scale, in -dBov, 0 to 127. */
export function pcmLevel(pcm: Uint8Array): number {
  const samples = pcm.byteLength >> 1;
  if (!samples) return 127;
  const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  let sum = 0;
  for (let index = 0; index < samples; index++) { const sample = view.getInt16(index * 2, true) / 32768; sum += sample * sample; }
  const rms = Math.sqrt(sum / samples);
  return rms <= 0 ? 127 : Math.min(127, Math.max(0, Math.round(-20 * Math.log10(rms))));
}

/**
 * A 16-bit sequence number as a count that goes on past 65535 (RFC 3711, section 3.3.1): the number nearest to the
 * highest seen so far. SRTP needs it for its packet index, and the reordering buffer to order packets across a wrap.
 */
export function sequenceExtender() {
  let highest: number | undefined;
  return {
    /** The extended number of `sequence`, without remembering it; below 0 for a packet from before the first one. */
    of(sequence: number): number {
      if (highest === undefined) return sequence;
      const cycles = Math.floor(highest / 65536) * 65536, low = highest % 65536;
      let extended = cycles + sequence;
      if (sequence - low > 32768) extended -= 65536;
      else if (low - sequence > 32768) extended += 65536;
      return extended;
    },
    /** Remembers an extended number once its packet was accepted. */
    seen(extended: number) { if (highest === undefined || extended > highest) highest = extended; },
  };
}
