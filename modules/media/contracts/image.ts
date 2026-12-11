/*
 * The image file (kind `image`): what an image editor keeps for a picture, and the rules by which the page and the
 * server check it. The source picture is kept as it arrived and is never redrawn; a frame says which part of it is
 * shown, so an edit can always be taken back and nothing is lost by editing twice.
 *
 * How the result is drawn, for whoever draws it:
 *   1. the source, upright (its EXIF orientation applied), `width` by `height`;
 *   2. turned counterclockwise by `turns` quarter turns, which swaps its sides on an odd count;
 *   3. turned clockwise by `angle` degrees around the frame's centre;
 *   4. cut to the frame: `width` by `height` source pixels, centred on (`cx`, `cy`) of the turned picture, its sides
 *      parallel to the result's.
 * A frame never reaches beyond the picture: the result has no empty corners.
 *
 * Where the source's bytes are (OD2, decision 0093): in version 2 they are a part of the image file, which its content
 * names, so a save carries the frame and not the picture. Version 1 carried them in the content, in base64; such files
 * are read for good; on a workspace server the editor puts one's source as a part when someone who may edit it opens
 * it, and their next save writes version 2. A page without a server has no parts and keeps writing version 1.
 */
import { FILE_PART_NAME } from "@open-workspace/core/file-parts";

/** The kind written into every image file. It never changes once files exist. */
export const IMAGE_KIND = "image";

/** The version of the content the editor writes where files own parts. */
export const IMAGE_VERSION = 2;

/** The media types a source may have: what every supported browser decodes to pixels. */
export const SOURCE_TYPES = ["image/png", "image/jpeg", "image/webp", "image/bmp", "image/avif"] as const;
export type SourceType = typeof SOURCE_TYPES[number];

/**
 * The largest source an image file takes, in bytes. Version 1 carries it inside the content, which travels whole with
 * every save, so it stays well below the request limit. As a part it is also held to the largest part a file takes
 * (Drive's `files.maxPartMegabytes`, 50 MB by default), which is above it; an organization that lowers that setting
 * below 24 MB refuses a larger picture with Drive's reason.
 */
export const MAX_SOURCE_BYTES = 24 * 1024 * 1024;
/** How far the fine rotation goes either way, in degrees. */
export const ANGLE_LIMIT = 90;
/** The smallest side of a frame, in source pixels. */
export const MIN_FRAME = 8;

export interface ImageSize { width: number; height: number }
/** The picture as it arrived: its type, its upright size in pixels, and the name of the part of the file that holds its bytes. */
export interface ImageSource extends ImageSize { type: SourceType; part: string }
/** The picture as version 1 kept it: its bytes in base64 inside the content, its type, and its upright size in pixels. */
export interface InlineSource extends ImageSize { type: SourceType; data: string }
/** The part of the turned picture that is shown, in source pixels. */
export interface ImageFrame extends ImageSize { cx: number; cy: number }
export interface ImageTransform { turns: 0 | 1 | 2 | 3; angle: number; frame: ImageFrame }
/** The content of an image file, as the editor saves it where files own parts. */
export interface ImageDocument { version: 2; source: ImageSource; transform: ImageTransform }
/** The content of an image file of version 1, with its source inside. Read for good; written only where files own no parts. */
export interface InlineImageDocument { version: 1; source: InlineSource; transform: ImageTransform }
/** What an image file may hold: either version. */
export type ImageContent = ImageDocument | InlineImageDocument;

/** How far past the edge a corner may lie, in source pixels: what turning a frame back and forth costs in arithmetic. */
const TOLERANCE = 1e-6;
const radians = (degrees: number) => degrees * Math.PI / 180;

/** The picture's size after its quarter turns. */
export const turnedSize = (source: ImageSize, turns: number): ImageSize =>
  turns % 2 ? { width: source.height, height: source.width } : { width: source.width, height: source.height };

/** The whole picture, unturned. */
export const wholeFrame = (size: ImageSize): ImageFrame => ({ cx: size.width / 2, cy: size.height / 2, width: size.width, height: size.height });
export const identity = (source: ImageSize): ImageTransform => ({ turns: 0, angle: 0, frame: wholeFrame(source) });

/** A point of the result, measured from the frame's centre, as a point of the turned picture. */
export function toPicture(frame: ImageFrame, angle: number, x: number, y: number): { x: number; y: number } {
  const turn = radians(-angle), cos = Math.cos(turn), sin = Math.sin(turn);
  return { x: frame.cx + x * cos - y * sin, y: frame.cy + x * sin + y * cos };
}

/** Whether every corner of the frame lies on the picture. */
export function fits(size: ImageSize, frame: ImageFrame, angle: number): boolean {
  if (!(frame.width > 0) || !(frame.height > 0)) return false;
  for (const [sx, sy] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) {
    const corner = toPicture(frame, angle, sx * frame.width / 2, sy * frame.height / 2);
    if (corner.x < -TOLERANCE || corner.y < -TOLERANCE || corner.x > size.width + TOLERANCE || corner.y > size.height + TOLERANCE) return false;
  }
  return true;
}

const between = (from: ImageFrame, to: ImageFrame, share: number): ImageFrame => ({
  cx: from.cx + (to.cx - from.cx) * share, cy: from.cy + (to.cy - from.cy) * share,
  width: from.width + (to.width - from.width) * share, height: from.height + (to.height - from.height) * share,
});

/**
 * The frame nearest to `to` on the way from `from` that still fits. The frames that fit form a convex set, so the
 * way from one that fits is cut at one point. `from` has to fit.
 */
export function limit(size: ImageSize, from: ImageFrame, to: ImageFrame, angle: number): ImageFrame {
  if (fits(size, to, angle)) return to;
  let low = 0, high = 1;
  for (let step = 0; step < 32; step++) {
    const middle = (low + high) / 2;
    if (fits(size, between(from, to, middle), angle)) low = middle; else high = middle;
  }
  return between(from, to, low);
}

/** `frame` made smaller around its centre until it fits at `angle`; unchanged when it fits already. */
export function shrunk(size: ImageSize, frame: ImageFrame, angle: number): ImageFrame {
  return limit(size, { ...frame, width: 0, height: 0 }, frame, angle);
}

/** The largest frame of the proportion `ratio` (width over height) around a centre, the picture's own by default. */
export function largest(size: ImageSize, angle: number, ratio: number, centre?: { cx: number; cy: number }): ImageFrame {
  const cx = Math.min(size.width, Math.max(0, centre?.cx ?? size.width / 2)), cy = Math.min(size.height, Math.max(0, centre?.cy ?? size.height / 2));
  // Nothing wider than twice the longer side fits, whatever the angle.
  const reach = 2 * Math.max(size.width, size.height);
  const width = ratio >= 1 ? reach : reach * ratio, height = width / ratio;
  return limit(size, { cx, cy, width: 0, height: 0 }, { cx, cy, width, height }, angle);
}

/** One more quarter turn counterclockwise: the frame turns with the picture, so the result turns as a whole. */
export function turned(source: ImageSize, transform: ImageTransform): ImageTransform {
  const before = turnedSize(source, transform.turns), { frame } = transform;
  return {
    turns: ((transform.turns + 1) % 4) as ImageTransform["turns"], angle: transform.angle,
    frame: { cx: frame.cy, cy: before.width - frame.cx, width: frame.height, height: frame.width },
  };
}

/** The result's size in pixels. */
export const outputSize = (transform: ImageTransform): ImageSize =>
  ({ width: Math.max(1, Math.round(transform.frame.width)), height: Math.max(1, Math.round(transform.frame.height)) });

const number = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

/** A transform as it may be kept for `source`, or the reason it may not. */
export function checkedTransform(source: ImageSize, value: unknown): { transform: ImageTransform } | { reason: string } {
  const given = value as Partial<ImageTransform> | null | undefined, frame = given?.frame as Partial<ImageFrame> | undefined;
  if (!given || typeof given !== "object" || !frame || typeof frame !== "object") return { reason: "A transform names its turns, its angle and its frame." };
  if (![0, 1, 2, 3].includes(given.turns as number)) return { reason: "Turns are 0, 1, 2 or 3 quarter turns counterclockwise." };
  if (!number(given.angle) || Math.abs(given.angle) > ANGLE_LIMIT) return { reason: `The angle is between -${ANGLE_LIMIT} and ${ANGLE_LIMIT} degrees.` };
  if (!number(frame.cx) || !number(frame.cy) || !number(frame.width) || !number(frame.height)) return { reason: "A frame names its centre and its size in source pixels." };
  if (frame.width < 1 || frame.height < 1) return { reason: "A frame is at least one pixel wide and high." };
  const kept: ImageFrame = { cx: frame.cx, cy: frame.cy, width: frame.width, height: frame.height };
  const angle = given.angle, turns = given.turns as ImageTransform["turns"];
  if (!fits(turnedSize(source, turns), kept, angle)) return { reason: "The frame reaches beyond the picture at this angle." };
  return { transform: { turns, angle, frame: kept } };
}

/**
 * What an image file holds, when it is one, of either version: a saved content of another shape is `undefined`. A
 * broken frame falls back to the whole picture, so a file always opens.
 */
export function imageDocument(value: unknown): ImageContent | undefined {
  const given = value as { version?: unknown; source?: unknown; transform?: unknown } | null | undefined;
  const source = given?.source as Partial<ImageSource & InlineSource> | undefined;
  if (!given || typeof given !== "object" || (given.version !== 1 && given.version !== 2) || !source || typeof source !== "object") return undefined;
  if (!SOURCE_TYPES.includes(source.type as SourceType)) return undefined;
  if (!number(source.width) || !number(source.height) || source.width < 1 || source.height < 1) return undefined;
  const type = source.type as SourceType, size = { width: Math.round(source.width), height: Math.round(source.height) };
  const checked = checkedTransform(size, given.transform), transform = "transform" in checked ? checked.transform : identity(size);
  if (given.version === 2) {
    if (typeof source.part !== "string" || !FILE_PART_NAME.test(source.part)) return undefined;
    return { version: 2, source: { type, part: source.part, ...size }, transform };
  }
  if (typeof source.data !== "string" || !source.data) return undefined;
  return { version: 1, source: { type, data: source.data, ...size }, transform };
}

/** Whether a content keeps its source inside, as version 1 did. */
export const isInline = (document: ImageContent): document is InlineImageDocument => document.version === 1;

/** A new image file's content, its source the part named `part` and the whole of it in the frame. */
export const partDocument = (type: SourceType, size: ImageSize, part: string): ImageDocument =>
  ({ version: 2, source: { type, part, width: size.width, height: size.height }, transform: identity(size) });

/**
 * A version 1 content as version 2, once its source's bytes are the part named `part` of the same file. Nothing but
 * where the bytes are changes: the type, the size and the frame stay as they were.
 */
export function upgraded(document: InlineImageDocument, part: string): ImageDocument {
  const { type, width, height } = document.source;
  return { version: 2, source: { type, part, width, height }, transform: document.transform };
}

const ascii = (bytes: Uint8Array, at: number, length: number) => String.fromCharCode(...bytes.subarray(at, at + length));
const big = (bytes: Uint8Array, at: number) => ((bytes[at] << 24) | (bytes[at + 1] << 16) | (bytes[at + 2] << 8) | bytes[at + 3]) >>> 0;

/** What the bytes are, by how they begin: a browser's word for an upload's type is often empty or wrong. */
export function sniffed(bytes: Uint8Array): SourceType | "image/gif" | "image/svg+xml" | undefined {
  if (bytes.length >= 8 && big(bytes, 0) === 0x89504e47 && big(bytes, 4) === 0x0d0a1a0a) return "image/png";
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.length >= 12 && ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 4) === "WEBP") return "image/webp";
  if (bytes.length >= 2 && ascii(bytes, 0, 2) === "BM") return "image/bmp";
  if (bytes.length >= 12 && ascii(bytes, 4, 4) === "ftyp" && ["avif", "avis"].includes(ascii(bytes, 8, 4))) return "image/avif";
  if (bytes.length >= 6 && ["GIF87a", "GIF89a"].includes(ascii(bytes, 0, 6))) return "image/gif";
  const start = new TextDecoder().decode(bytes.subarray(0, 1024)).replace(/^﻿/, "").trimStart().toLowerCase();
  if (start.startsWith("<svg") || (start.startsWith("<?xml") && start.includes("<svg")) || (start.startsWith("<!--") && start.includes("<svg"))) return "image/svg+xml";
  return undefined;
}

/** Whether a PNG, WebP or AVIF moves. An editor shows one frame, so editing such a picture would drop the rest. */
export function animated(bytes: Uint8Array): boolean {
  const type = sniffed(bytes);
  if (type === "image/png") {
    // An animated PNG announces itself in an `acTL` chunk before the first picture data.
    for (let at = 8; at + 8 <= bytes.length;) {
      const length = big(bytes, at), name = ascii(bytes, at + 4, 4);
      if (name === "acTL") return true;
      if (name === "IDAT") return false;
      at += 12 + length;
    }
    return false;
  }
  // The extended header's flags say whether a WebP has animation frames.
  if (type === "image/webp") return bytes.length > 20 && ascii(bytes, 12, 4) === "VP8X" && (bytes[20] & 0x02) !== 0;
  if (type === "image/avif") return ascii(bytes, 8, 4) === "avis";
  return false;
}
