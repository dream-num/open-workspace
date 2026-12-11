/*
 * What can be known of a picture's bytes without decoding them: its size as it is shown, which way up a camera wrote
 * it, and whether the image editor takes it. The page asks before it makes a file, the server when a program makes an
 * image file from bytes, and the picture renderer (services/covers) before it decodes anything, so that a file whose
 * header promises more pixels than anyone can hold is refused while it is still small.
 *
 * It also says what is sent to that renderer and what it answers. Nothing here imports more than its neighbour in this
 * folder, so the renderer, which is installed apart from the workspace, loads it as it is.
 */
import type { ImageArea } from "./draw.ts";
import type { ImageSize, ImageTransform } from "./image.ts";

/** The longest side and the most pixels a picture has in the editor: what a canvas holds in every supported browser. */
export const MAX_SIDE = 16384, MAX_PIXELS = 16384 * 8192;

/** Kinds of picture the bytes can be told apart as. Only some of them are kept in an image file (`SOURCE_TYPES`). */
export type PictureType = "image/png" | "image/jpeg" | "image/webp" | "image/bmp" | "image/avif" | "image/gif" | "image/svg+xml" | "image/tiff" | "image/heic";

const ascii = (bytes: Uint8Array, at: number, length: number) => String.fromCharCode(...bytes.subarray(at, at + length));
const view = (bytes: Uint8Array) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

/** The brands a HEIC picture's file names itself by (ISO/IEC 23008-12): HEVC coded, which no permissive decoder reads. The later four are sequences. */
const HEIC_BRANDS = ["heic", "heix", "heim", "heis", "hevc", "hevx", "hevm", "hevs"], HEIC_SEQUENCES = HEIC_BRANDS.slice(4);

/** What the bytes are, by how they begin: a browser's word for an upload's type is often empty or wrong. */
export function sniffed(bytes: Uint8Array): PictureType | undefined {
  const head = bytes.subarray(0, 8);
  const starts = (...expected: number[]) => head.length >= expected.length && expected.every((value, at) => head[at] === value);
  if (starts(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "image/png";
  if (starts(0xff, 0xd8, 0xff)) return "image/jpeg";
  if (bytes.length >= 12 && ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 4) === "WEBP") return "image/webp";
  if (starts(0x42, 0x4d)) return "image/bmp";
  // Classic TIFF, in either byte order. BigTIFF (43) is not read by anything here.
  if (starts(0x49, 0x49, 0x2a, 0x00) || starts(0x4d, 0x4d, 0x00, 0x2a)) return "image/tiff";
  if (bytes.length >= 12 && ascii(bytes, 4, 4) === "ftyp") {
    const end = Math.min(bytes.length, view(bytes).getUint32(0), 256), brands = [ascii(bytes, 8, 4)];
    // A picture may name a general brand first (mif1) and what it is coded with after it.
    for (let at = 16; at + 4 <= end; at += 4) brands.push(ascii(bytes, at, 4));
    if (brands.some((brand) => brand === "avif" || brand === "avis")) return "image/avif";
    if (brands.some((brand) => HEIC_BRANDS.includes(brand))) return "image/heic";
    return undefined;
  }
  if (bytes.length >= 6 && ["GIF87a", "GIF89a"].includes(ascii(bytes, 0, 6))) return "image/gif";
  const start = new TextDecoder().decode(bytes.subarray(0, 1024)).replace(/^﻿/, "").trimStart().toLowerCase();
  if (start.startsWith("<svg") || ((start.startsWith("<?xml") || start.startsWith("<!--") || start.startsWith("<!doctype svg")) && start.includes("<svg"))) return "image/svg+xml";
  return undefined;
}

/** Whether a PNG, WebP, AVIF or HEIC moves. An editor shows one frame, so editing such a picture would drop the rest. */
export function animated(bytes: Uint8Array): boolean {
  const type = sniffed(bytes);
  if (type === "image/png") {
    // An animated PNG announces itself in an `acTL` chunk before the first picture data.
    for (const { name } of pngChunks(bytes)) {
      if (name === "acTL") return true;
      if (name === "IDAT") return false;
    }
    return false;
  }
  // The extended header's flags say whether a WebP has animation frames.
  if (type === "image/webp") return bytes.length > 20 && ascii(bytes, 12, 4) === "VP8X" && (bytes[20] & 0x02) !== 0;
  if (type === "image/avif") return ascii(bytes, 8, 4) === "avis";
  if (type === "image/heic") return HEIC_SEQUENCES.includes(ascii(bytes, 8, 4));
  return false;
}

function* pngChunks(bytes: Uint8Array) {
  const data = view(bytes);
  for (let at = 8; at + 8 <= bytes.length;) {
    const length = data.getUint32(at);
    yield { name: ascii(bytes, at + 4, 4), at: at + 8, length };
    at += 12 + length;
  }
}

/**
 * The orientation a TIFF structure states (tag 274), 1 to 8, which is how EXIF keeps it in every format: 1 is
 * upright, 2 to 4 are mirrored or upside down, 5 to 8 lie on their side. Anything broken is upright.
 */
function exifOrientation(bytes: Uint8Array, start: number, length: number): number {
  const end = Math.min(bytes.length, start + length);
  if (start + 8 > end) return 1;
  const order = ascii(bytes, start, 2), little = order === "II", data = view(bytes);
  if (!little && order !== "MM") return 1;
  const directory = start + data.getUint32(start + 4, little);
  if (directory + 2 > end) return 1;
  const entries = data.getUint16(directory, little);
  for (let index = 0; index < entries; index++) {
    const at = directory + 2 + index * 12;
    if (at + 12 > end) return 1;
    if (data.getUint16(at, little) !== 274) continue;
    const value = data.getUint16(at + 8, little);
    return value >= 1 && value <= 8 ? value : 1;
  }
  return 1;
}

/** The size a JPEG's frame states and its EXIF orientation, read past the segments before it. */
function jpegHeader(bytes: Uint8Array) {
  const data = view(bytes);
  let orientation = 1, told = false;
  for (let at = 2; at + 4 <= bytes.length;) {
    if (bytes[at] !== 0xff) return undefined;
    const marker = bytes[at + 1];
    // Fill bytes, and markers that stand alone.
    if (marker === 0xff) { at++; continue; }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) { at += 2; continue; }
    const length = data.getUint16(at + 2);
    if (length < 2) return undefined;
    // Every start of frame but the tables that share its range (DHT, JPG and DAC).
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      return at + 9 <= bytes.length ? { width: data.getUint16(at + 7), height: data.getUint16(at + 5), orientation } : undefined;
    }
    if (marker === 0xda || marker === 0xd9) return undefined;
    if (!told && marker === 0xe1 && ascii(bytes, at + 4, 6) === "Exif\0\0") {
      orientation = exifOrientation(bytes, at + 10, length - 8);
      told = true;
    }
    at += 2 + length;
  }
  return undefined;
}

function webpHeader(bytes: Uint8Array) {
  const data = view(bytes), kind = ascii(bytes, 12, 4);
  const three = (at: number) => data.getUint8(at) | (data.getUint8(at + 1) << 8) | (data.getUint8(at + 2) << 16);
  if (bytes.length < 30) return undefined;
  // A browser shows a WebP as it is coded, whatever EXIF it carries, so its orientation is left out here too.
  if (kind === "VP8X") return { width: three(24) + 1, height: three(27) + 1, orientation: 1 };
  if (kind === "VP8 ") return { width: data.getUint16(26, true) & 0x3fff, height: data.getUint16(28, true) & 0x3fff, orientation: 1 };
  if (kind !== "VP8L") return undefined;
  const bits = data.getUint32(21, true);
  return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1, orientation: 1 };
}

function pngHeader(bytes: Uint8Array) {
  if (bytes.length < 24) return undefined;
  const data = view(bytes);
  let orientation = 1;
  for (const { name, at, length } of pngChunks(bytes)) {
    if (name === "IDAT") break;
    if (name === "eXIf") orientation = exifOrientation(bytes, at, length);
  }
  return { width: data.getUint32(16), height: data.getUint32(20), orientation };
}

function bmpHeader(bytes: Uint8Array) {
  if (bytes.length < 26) return undefined;
  const data = view(bytes);
  // The oldest header keeps its sides in 16 bits; every later one in 32, the height negative for rows from the top.
  return data.getUint32(14, true) === 12 ? { width: data.getUint16(18, true), height: data.getUint16(20, true), orientation: 1 }
    : { width: Math.abs(data.getInt32(18, true)), height: Math.abs(data.getInt32(22, true)), orientation: 1 };
}

/** The boxes of an ISO media file between two places. One that claims more than there is ends the reading. */
function* boxes(bytes: Uint8Array, from: number, to: number) {
  const data = view(bytes);
  for (let at = from; at + 8 <= to;) {
    const size = data.getUint32(at), end = size === 0 ? to : at + size;
    if (size === 1 || (size !== 0 && size < 8) || end > to) return;
    yield { name: ascii(bytes, at + 4, 4), from: at + 8, to: end };
    at = end;
  }
}

/**
 * The size of an AVIF's or a HEIC's primary picture after the quarter turn its container states (`irot`), which decoders
 * apply. An EXIF orientation beside it says the same once more and is not applied again.
 */
function heifHeader(bytes: Uint8Array) {
  const data = view(bytes);
  const find = (from: number, to: number, name: string) => [...boxes(bytes, from, to)].find((box) => box.name === name);
  const meta = find(0, bytes.length, "meta");
  const pitm = meta && find(meta.from + 4, meta.to, "pitm"), iprp = meta && find(meta.from + 4, meta.to, "iprp");
  const ipco = iprp && find(iprp.from, iprp.to, "ipco"), ipma = iprp && find(iprp.from, iprp.to, "ipma");
  if (!pitm || !ipco || !ipma || pitm.from + 8 > bytes.length) return undefined;
  const primary = data.getUint8(pitm.from) === 0 ? data.getUint16(pitm.from + 4) : data.getUint32(pitm.from + 4);
  const properties = [...boxes(bytes, ipco.from, ipco.to)];
  const version = data.getUint8(ipma.from), wide = (data.getUint8(ipma.from + 3) & 1) === 1;
  let at = ipma.from + 8;
  const read = (size: 1 | 2 | 4) => {
    if (at + size > ipma.to) throw new RangeError("The association box ends early.");
    const value = size === 1 ? data.getUint8(at) : size === 2 ? data.getUint16(at) : data.getUint32(at);
    at += size;
    return value;
  };
  for (let left = data.getUint32(ipma.from + 4); left > 0; left--) {
    const item = read(version < 1 ? 2 : 4), count = read(1);
    let size: ImageSize | undefined, turned = false;
    for (let index = 0; index < count; index++) {
      const property = properties[(wide ? read(2) & 0x7fff : read(1) & 0x7f) - 1];
      if (property?.name === "ispe") size = { width: data.getUint32(property.from + 4), height: data.getUint32(property.from + 8) };
      if (property?.name === "irot") turned = data.getUint8(property.from) % 2 === 1;
    }
    if (item === primary) return size && { width: turned ? size.height : size.width, height: turned ? size.width : size.height, orientation: 1 };
  }
  return undefined;
}

function gifHeader(bytes: Uint8Array) {
  return bytes.length < 10 ? undefined : { width: view(bytes).getUint16(6, true), height: view(bytes).getUint16(8, true), orientation: 1 };
}

/** The first page of a TIFF, as its directory states it. */
function tiffHeader(bytes: Uint8Array) {
  const data = view(bytes), little = bytes[0] === 0x49, directory = data.getUint32(4, little);
  if (directory + 2 > bytes.length) return undefined;
  const entries = data.getUint16(directory, little);
  let width = 0, height = 0;
  for (let index = 0; index < entries; index++) {
    const at = directory + 2 + index * 12;
    if (at + 12 > bytes.length) return undefined;
    const tag = data.getUint16(at, little), value = data.getUint16(at + 2, little) === 3 ? data.getUint16(at + 8, little) : data.getUint32(at + 8, little);
    if (tag === 256) width = value;
    if (tag === 257) height = value;
  }
  return { width, height, orientation: exifOrientation(bytes, 0, bytes.length) };
}

const headers: Partial<Record<PictureType, (bytes: Uint8Array) => ImageSize & { orientation: number } | undefined>> = {
  "image/png": pngHeader, "image/jpeg": jpegHeader, "image/webp": webpHeader, "image/bmp": bmpHeader, "image/avif": heifHeader, "image/heic": heifHeader,
  "image/gif": gifHeader, "image/tiff": tiffHeader,
};

/** What a picture's header states. */
export interface PictureHeader {
  type: PictureType;
  /** The size in pixels as the picture is shown: upright, after the orientation a camera wrote. */
  size: ImageSize;
  /** The orientation the file states, 1 to 8, as EXIF numbers it. 1 is upright. */
  orientation: number;
}

/** A picture's kind, upright size and orientation, read from its header alone; `undefined` when the header does not say. */
export function pictureHeader(bytes: Uint8Array): PictureHeader | undefined {
  const type = sniffed(bytes);
  let found: ImageSize & { orientation: number } | undefined;
  // A header that points past the end of the file is a broken one, whatever reads it.
  try { found = type && headers[type]?.(bytes); } catch { return undefined; }
  if (!type || !found || !(found.width >= 1) || !(found.height >= 1)) return undefined;
  const { width, height, orientation } = found;
  return { type, size: orientation >= 5 ? { width: height, height: width } : { width, height }, orientation };
}

/**
 * Turns a context so that what is drawn at the origin at the coded size shows upright: the orientation's own turn or
 * mirror. `coded` is the size before it.
 */
export function upright(context: { transform(a: number, b: number, c: number, d: number, e: number, f: number): void }, orientation: number, { width, height }: ImageSize) {
  if (orientation === 2) context.transform(-1, 0, 0, 1, width, 0);
  if (orientation === 3) context.transform(-1, 0, 0, -1, width, height);
  if (orientation === 4) context.transform(1, 0, 0, -1, 0, height);
  if (orientation === 5) context.transform(0, 1, 1, 0, 0, 0);
  if (orientation === 6) context.transform(0, 1, -1, 0, height, 0);
  if (orientation === 7) context.transform(0, -1, -1, 0, height, width);
  if (orientation === 8) context.transform(0, -1, 1, 0, 0, width);
}

/** Why a picture cannot become an image file, or cannot be drawn. */
export type PictureRefusal = "type" | "heic" | "animated" | "pages" | "large" | "decode" | "time" | "memory";

/*
 * The picture renderer (decision 0103): two addresses beside the covers' on the optional service. It takes a picture's
 * bytes and an order, and answers the drawn picture's bytes. Nothing of the workspace, no id, no name and no person, is
 * sent with them.
 */
export const pictureRoutes = { ready: "picture/ready", draw: "picture/draw" } as const;
/** The request header that carries a `PictureOrder` as JSON. */
export const PICTURE_ORDER = "x-picture-order";
/** The answer's header with the source's upright size, `width,height`. */
export const PICTURE_SOURCE_SIZE = "x-picture-source-size";

/** What to draw from the bytes that come with it. */
export interface PictureOrder {
  type: "image/png" | "image/jpeg" | "image/webp";
  /** The source's upright size and the transform the content keeps. Left out: the whole picture, upright. */
  source?: ImageSize;
  transform?: ImageTransform;
  /** The widest the result may be, for a small picture. Left out: its own size. */
  width?: number;
  /** The result is laid whole and centred on an empty canvas of this size, scaled to fit it: what a model is sent (./asks.ts). */
  canvas?: ImageSize;
  /** Pictures laid over the result, in this order. */
  over?: PictureLayer[];
}
/** A picture laid over a result. Its bytes follow the source's in the body, and those of the layers before it. */
export interface PictureLayer {
  /** How many bytes of the body are its own. */
  bytes: number;
  /** The part of it that is drawn, in its own pixels. Left out: the whole. */
  from?: ImageArea;
  /** Where on the drawn result it lies, in the result's pixels as drawn. */
  to: ImageArea;
  /** It takes the place of what is there, see-through pixels too. Left out: it is laid over it. */
  replaces?: boolean;
  /** With `replaces`: how far in from each edge the one turns into the other, in pixels of the result. At an edge of the result itself nothing does. */
  soft?: number;
}
/** The most pictures laid over one result. */
export const MAX_LAYERS = 4;

/** What `GET picture/ready` answers. `sources` are the media types it decodes, HEIC among them where its operator added a reader. */
export interface PictureServiceStatus { ready: boolean; sources: string[] }
/** What a refused order answers with, as 422: trying again gives the same. */
export interface PictureServiceRefusal { reason: PictureRefusal }
