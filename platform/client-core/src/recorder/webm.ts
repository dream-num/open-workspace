/*
 * A browser's recorder writes WebM as it goes and never goes back to say how long the recording is: the file plays,
 * but a player shows no length and cannot seek in it. The recorder knows the length, so it is written into the
 * file's header here, in the client, before the file is uploaded (CHAT-167). Nothing is converted.
 *
 * Only the header is touched: the Duration is added to the Segment's Info, whose size grows by the eleven bytes it
 * takes. A file that has an index of positions (a SeekHead or Cues), which a live recording does not, is left as it
 * is, since adding bytes would move what the index points at. So is anything that does not read as WebM.
 */

const EBML = 0x1a45dfa3, SEGMENT = 0x18538067, INFO = 0x1549a966, SEEK_HEAD = 0x114d9b74, CUES = 0x1c53bb6b, CLUSTER = 0x1f43b675;
const TIMECODE_SCALE = 0x2ad7b1, DURATION = 0x4489;

interface Element { id: number; sizeAt: number; sizeLength: number; size: number | undefined; dataAt: number }

function lengthOf(first: number): number {
  for (let length = 1; length <= 8; length++) if (first & (0x80 >> (length - 1))) return length;
  return 0;
}

function readElement(bytes: Uint8Array, at: number): Element | undefined {
  const idLength = lengthOf(bytes[at] ?? 0);
  if (!idLength || idLength > 4 || at + idLength >= bytes.length) return undefined;
  let id = 0;
  for (let index = 0; index < idLength; index++) id = id * 256 + bytes[at + index]!;
  const sizeAt = at + idLength, sizeLength = lengthOf(bytes[sizeAt] ?? 0);
  if (!sizeLength || sizeAt + sizeLength > bytes.length) return undefined;
  let size = bytes[sizeAt]! & (0xff >> sizeLength), unknown = size === (0xff >> sizeLength);
  for (let index = 1; index < sizeLength; index++) {
    const byte = bytes[sizeAt + index]!;
    if (byte !== 0xff) unknown = false;
    size = size * 256 + byte;
  }
  return { id, sizeAt, sizeLength, size: unknown ? undefined : size, dataAt: sizeAt + sizeLength };
}

/** A size written in `length` bytes, or nothing when it does not fit: all ones means "unknown" and is not a size. */
function sizeBytes(size: number, length: number): Uint8Array | undefined {
  if (size >= 2 ** (7 * length) - 1) return undefined;
  const out = new Uint8Array(length);
  let rest = size;
  for (let index = length - 1; index >= 0; index--) { out[index] = rest % 256; rest = Math.floor(rest / 256); }
  out[0]! |= 0x80 >> (length - 1);
  return out;
}

function float64(value: number): Uint8Array {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setFloat64(0, value);
  return out;
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) { out.set(part, at); at += part.length; }
  return out;
}

/** The same recording with its length in the header; the bytes as they came when the header cannot be changed safely. */
export function withWebmDuration(bytes: Uint8Array, milliseconds: number): Uint8Array {
  if (!(milliseconds > 0)) return bytes;
  const header = readElement(bytes, 0);
  if (!header || header.id !== EBML || header.size === undefined) return bytes;
  const segment = readElement(bytes, header.dataAt + header.size);
  if (!segment || segment.id !== SEGMENT) return bytes;

  let info: Element | undefined;
  for (let at = segment.dataAt; at < bytes.length;) {
    const child = readElement(bytes, at);
    if (!child || child.id === SEEK_HEAD || child.id === CUES) return bytes;
    if (child.id === CLUSTER) break;
    if (child.size === undefined) return bytes;
    if (child.id === INFO) { info = child; break; }
    at = child.dataAt + child.size;
  }
  if (!info || info.size === undefined || info.dataAt + info.size > bytes.length) return bytes;

  let scale = 1_000_000;
  for (let at = info.dataAt; at < info.dataAt + info.size;) {
    const field = readElement(bytes, at);
    if (!field || field.size === undefined) return bytes;
    if (field.id === TIMECODE_SCALE) {
      scale = 0;
      for (let index = 0; index < field.size; index++) scale = scale * 256 + bytes[field.dataAt + index]!;
    }
    if (field.id === DURATION) {
      // A length is already there, as a browser writes it when it can: say the true one in its place.
      if (field.size !== 8 && field.size !== 4) return bytes;
      const out = bytes.slice();
      const view = new DataView(out.buffer, field.dataAt, field.size);
      const value = milliseconds * 1_000_000 / (scale || 1_000_000);
      if (field.size === 8) view.setFloat64(0, value); else view.setFloat32(0, value);
      return out;
    }
    at = field.dataAt + field.size;
  }
  if (!scale) return bytes;

  const duration = concat([new Uint8Array([0x44, 0x89, 0x88]), float64(milliseconds * 1_000_000 / scale)]);
  const infoSize = sizeBytes(info.size + duration.length, info.sizeLength) ?? sizeBytes(info.size + duration.length, info.sizeLength + 1);
  if (!infoSize) return bytes;
  const grown = duration.length + infoSize.length - info.sizeLength;
  // A Segment that says its size must say the new one; one written while recording says "unknown" and needs nothing.
  const segmentSize = segment.size === undefined ? bytes.subarray(segment.sizeAt, segment.dataAt) : sizeBytes(segment.size + grown, segment.sizeLength);
  if (!segmentSize) return bytes;
  return concat([
    bytes.subarray(0, segment.sizeAt), segmentSize,
    bytes.subarray(segment.dataAt, info.sizeAt), infoSize,
    bytes.subarray(info.dataAt, info.dataAt + info.size), duration,
    bytes.subarray(info.dataAt + info.size),
  ]);
}
