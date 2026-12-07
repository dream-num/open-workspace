import { createHmac, randomUUID } from "node:crypto";
import { deflateRawSync, deflateSync, inflateRawSync, inflateSync } from "node:zlib";
import {
  AI_DISCLOSURE_GENERATOR,
  IPTC_TRAINED_ALGORITHMIC_MEDIA,
  buildC2paManifestPayload,
  buildGb45438Payload,
  crc32,
  defaultExplicitLabel,
  embedHtmlAiDisclosure,
  embedJpegAiMetadata,
  embedMp3AiMetadata,
  embedMp4AiMetadata,
  embedPdfAiMetadata,
  embedPngAiMetadata,
  embedWavAiMetadata,
  embedWebmOrOggAiMetadata,
  embedWebpAiMetadata,
  emptyInspection,
  inspectCoreAiProvenance,
  isJpegBytes,
  isMp3Bytes,
  isMp4Bytes,
  isPdfBytes,
  isPngBytes,
  isWavBytes,
  isWebmOrOggBytes,
  isWebpBytes,
  makePngChunk,
  mergeC2paManifestInto,
  mergeGb45438Into,
  mergeInspections,
  type AiContentKind,
  type AiDisclosurePolicy,
  type AiDisclosureRecord,
  type AiDisclosureUserPreferences,
  type AiExplicitPlacement,
  type AiProvenanceInspection,
  type AiProvenanceMetadataInput,
  type AiProvenanceStandard,
  type AiSourceOrigin,
  type AiTextMark,
  type EffectiveAiDisclosurePolicy,
  type FileAiDisclosureSummary,
} from "@open-workspace/core/ai-disclosure";
import { token } from "./module.ts";

/*
 * Server-side AI content disclosure codecs, visible PNG label compositor, OOXML ZIP metadata
 * injector/reader, and cross-module `AI_DISCLOSURE_PORT` (BP65; Requirement W.1 - W.6).
 *
 * Pure TypeScript using only Node.js built-ins (`node:zlib`, `node:crypto`). Zero external
 * dependencies, zero native binaries. No mark-removal capability exists anywhere.
 */

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: false });

function readU32be(buf: Uint8Array, off: number): number {
  return ((buf[off] << 24) | (buf[off + 1] << 16) | (buf[off + 2] << 8) | buf[off + 3]) >>> 0;
}

function readU16le(buf: Uint8Array, off: number): number {
  return buf[off] | (buf[off + 1] << 8);
}

function readU32le(buf: Uint8Array, off: number): number {
  return (buf[off] | (buf[off + 1] << 8) | (buf[off + 2] << 16) | (buf[off + 3] << 24)) >>> 0;
}

function writeU16le(buf: Uint8Array, off: number, val: number) {
  buf[off] = val & 0xff;
  buf[off + 1] = (val >>> 8) & 0xff;
}

function writeU32le(buf: Uint8Array, off: number, val: number) {
  buf[off] = val & 0xff;
  buf[off + 1] = (val >>> 8) & 0xff;
  buf[off + 2] = (val >>> 16) & 0xff;
  buf[off + 3] = (val >>> 24) & 0xff;
}

function asciiAt(buf: Uint8Array, off: number, len: number): string {
  let out = "";
  for (let i = 0; i < len && off + i < buf.byteLength; i++) out += String.fromCharCode(buf[off + i]);
  return out;
}

function concatBytes(...parts: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const p of parts) total += p.byteLength;
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.byteLength;
  }
  return out;
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function unescapeXml(value: string): string {
  return value
    .replace(/&quot;/g, "\"")
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

/* ---- 1. Pure-TypeScript PNG Decoder & Visible Corner Label Compositor ---- */

/** Minimal 5×7 pixel bitmap font for crisp, self-contained ASCII raster labels (zero native font deps). */
const FONT_5X7: Record<string, readonly string[]> = {
  " ": ["00000", "00000", "00000", "00000", "00000", "00000", "00000"],
  "-": ["00000", "00000", "00000", "11111", "00000", "00000", "00000"],
  ".": ["00000", "00000", "00000", "00000", "00000", "01100", "01100"],
  ":": ["00000", "01100", "01100", "00000", "01100", "01100", "00000"],
  "/": ["00001", "00010", "00100", "00100", "01000", "10000", "00000"],
  "0": ["01110", "10001", "10011", "10101", "11001", "10001", "01110"],
  "1": ["00100", "01100", "00100", "00100", "00100", "00100", "01110"],
  "2": ["01110", "10001", "00001", "00110", "01000", "10000", "11111"],
  "3": ["11110", "00001", "00001", "01110", "00001", "00001", "11110"],
  "4": ["00010", "00110", "01010", "10010", "11111", "00010", "00010"],
  "5": ["11111", "10000", "11110", "00001", "00001", "10001", "01110"],
  "6": ["01110", "10000", "11110", "10001", "10001", "10001", "01110"],
  "7": ["11111", "00001", "00010", "00100", "01000", "01000", "01000"],
  "8": ["01110", "10001", "10001", "01110", "10001", "10001", "01110"],
  "9": ["01110", "10001", "10001", "01111", "00001", "00010", "01100"],
  A: ["01110", "10001", "10001", "11111", "10001", "10001", "10001"],
  B: ["11110", "10001", "10001", "11110", "10001", "10001", "11110"],
  C: ["01110", "10001", "10000", "10000", "10000", "10001", "01110"],
  D: ["11100", "10010", "10001", "10001", "10001", "10010", "11100"],
  E: ["11111", "10000", "10000", "11110", "10000", "10000", "11111"],
  F: ["11111", "10000", "10000", "11110", "10000", "10000", "10000"],
  G: ["01110", "10001", "10000", "10111", "10001", "10001", "01110"],
  H: ["10001", "10001", "10001", "11111", "10001", "10001", "10001"],
  I: ["01110", "00100", "00100", "00100", "00100", "00100", "01110"],
  J: ["00111", "00010", "00010", "00010", "10010", "10010", "01100"],
  K: ["10001", "10010", "10100", "11000", "10100", "10010", "10001"],
  L: ["10000", "10000", "10000", "10000", "10000", "10000", "11111"],
  M: ["10001", "11011", "10101", "10101", "10001", "10001", "10001"],
  N: ["10001", "11001", "10101", "10011", "10001", "10001", "10001"],
  O: ["01110", "10001", "10001", "10001", "10001", "10001", "01110"],
  P: ["11110", "10001", "10001", "11110", "10000", "10000", "10000"],
  Q: ["01110", "10001", "10001", "10001", "10101", "10010", "01101"],
  R: ["11110", "10001", "10001", "11110", "10100", "10010", "10001"],
  S: ["01111", "10000", "10000", "01110", "00001", "00001", "11110"],
  T: ["11111", "00100", "00100", "00100", "00100", "00100", "00100"],
  U: ["10001", "10001", "10001", "10001", "10001", "10001", "01110"],
  V: ["10001", "10001", "10001", "10001", "01010", "01010", "00100"],
  W: ["10001", "10001", "10001", "10101", "10101", "11011", "10001"],
  X: ["10001", "10001", "01010", "00100", "01010", "10001", "10001"],
  Y: ["10001", "10001", "01010", "00100", "00100", "00100", "00100"],
  Z: ["11111", "00001", "00010", "00100", "01000", "10000", "11111"],
  a: ["00000", "00000", "01110", "00001", "01111", "10001", "01111"],
  b: ["10000", "10000", "11110", "10001", "10001", "10001", "11110"],
  c: ["00000", "00000", "01110", "10000", "10000", "10001", "01110"],
  d: ["00001", "00001", "01111", "10001", "10001", "10001", "01111"],
  e: ["00000", "00000", "01110", "10001", "11111", "10000", "01110"],
  f: ["00110", "01001", "01000", "11100", "01000", "01000", "01000"],
  g: ["00000", "01111", "10001", "10001", "01111", "00001", "01110"],
  h: ["10000", "10000", "11110", "10001", "10001", "10001", "10001"],
  i: ["00100", "00000", "01100", "00100", "00100", "00100", "01110"],
  j: ["00010", "00000", "00110", "00010", "00010", "10010", "01100"],
  k: ["10000", "10000", "10010", "10100", "11000", "10100", "10010"],
  l: ["01100", "00100", "00100", "00100", "00100", "00100", "01110"],
  m: ["00000", "00000", "11010", "10101", "10101", "10101", "10001"],
  n: ["00000", "00000", "11110", "10001", "10001", "10001", "10001"],
  o: ["00000", "00000", "01110", "10001", "10001", "10001", "01110"],
  p: ["00000", "11110", "10001", "10001", "11110", "10000", "10000"],
  q: ["00000", "01111", "10001", "10001", "01111", "00001", "00001"],
  r: ["00000", "00000", "10110", "11001", "10000", "10000", "10000"],
  s: ["00000", "00000", "01111", "10000", "01110", "00001", "11110"],
  t: ["01000", "01000", "11110", "01000", "01000", "01001", "00110"],
  u: ["00000", "00000", "10001", "10001", "10001", "10011", "01101"],
  v: ["00000", "00000", "10001", "10001", "01010", "01010", "00100"],
  w: ["00000", "00000", "10001", "10101", "10101", "11011", "10001"],
  x: ["00000", "00000", "10001", "01010", "00100", "01010", "10001"],
  y: ["00000", "10001", "10001", "01111", "00001", "00010", "01100"],
  z: ["00000", "00000", "11111", "00010", "00100", "01000", "11111"],
};

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

export interface DecodedPng {
  width: number;
  height: number;
  colorType: number;
  rgba: Uint8Array;
  preservedChunks: { type: string; data: Uint8Array }[];
}

/** Hard safety caps against decompression bombs and abusive archives/images. */
export const MAX_AI_INSPECT_BYTES = 25 * 1024 * 1024;
const MAX_PNG_DIM = 16_384;
const MAX_PNG_PIXELS = 36_000_000;
const MAX_PNG_IDAT_BYTES = 25 * 1024 * 1024;
const MAX_ZIP_ENTRIES = 4096;
const MAX_ZIP_ENTRY_UNCOMPRESSED = 16 * 1024 * 1024;
const MAX_OOXML_MEDIA_ENTRIES = 64;
const MAX_OOXML_TOTAL_INFLATED = 32 * 1024 * 1024;

/** Decodes an 8-bit non-interlaced PNG (RGB, RGBA, Grayscale, or Grayscale+Alpha) into RGBA pixels. */
export function decodePngRgba(bytes: Uint8Array): DecodedPng | undefined {
  if (!isPngBytes(bytes)) return undefined;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  let totalIdatBytes = 0;
  const idats: Uint8Array[] = [];
  const preservedChunks: { type: string; data: Uint8Array }[] = [];

  let offset = 8;
  while (offset + 12 <= bytes.byteLength) {
    const len = readU32be(bytes, offset);
    if (offset + 12 + len > bytes.byteLength) return undefined;
    const type = asciiAt(bytes, offset + 4, 4);
    const data = bytes.subarray(offset + 8, offset + 8 + len);
    if (type === "IHDR" && len >= 13) {
      width = readU32be(data, 0);
      height = readU32be(data, 4);
      bitDepth = data[8];
      colorType = data[9];
      interlace = data[12];
    } else if (type === "IDAT") {
      totalIdatBytes += len;
      if (totalIdatBytes > MAX_PNG_IDAT_BYTES) return undefined;
      idats.push(data);
    } else if (type !== "IEND") {
      preservedChunks.push({ type, data: Uint8Array.from(data) });
    }
    offset += 12 + len;
    if (type === "IEND") break;
  }

  if (!width || !height || width > MAX_PNG_DIM || height > MAX_PNG_DIM || width * height > MAX_PNG_PIXELS) return undefined;
  if (bitDepth !== 8 || interlace !== 0 || idats.length === 0) return undefined;
  const bpp = colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 4 ? 2 : colorType === 0 ? 1 : 0;
  if (bpp === 0) return undefined;

  const stride = width * bpp;
  const expectedInflated = height * (stride + 1);
  let inflated: Buffer;
  try {
    inflated = inflateSync(concatBytes(...idats), { maxOutputLength: expectedInflated });
  } catch {
    return undefined;
  }

  if (inflated.byteLength < expectedInflated) return undefined;

  const raw = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const filter = inflated[y * (stride + 1)];
    const srcStart = y * (stride + 1) + 1;
    const dstStart = y * stride;
    for (let x = 0; x < stride; x++) {
      const val = inflated[srcStart + x];
      const a = x >= bpp ? raw[dstStart + x - bpp] : 0;
      const b = y > 0 ? raw[dstStart - stride + x] : 0;
      const c = x >= bpp && y > 0 ? raw[dstStart - stride + x - bpp] : 0;
      let out = val;
      if (filter === 1) out = (val + a) & 0xff;
      else if (filter === 2) out = (val + b) & 0xff;
      else if (filter === 3) out = (val + ((a + b) >>> 1)) & 0xff;
      else if (filter === 4) out = (val + paethPredictor(a, b, c)) & 0xff;
      raw[dstStart + x] = out;
    }
  }

  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0, p = 0; i < width * height; i++, p += 4) {
    if (bpp === 4) {
      rgba[p] = raw[i * 4];
      rgba[p + 1] = raw[i * 4 + 1];
      rgba[p + 2] = raw[i * 4 + 2];
      rgba[p + 3] = raw[i * 4 + 3];
    } else if (bpp === 3) {
      rgba[p] = raw[i * 3];
      rgba[p + 1] = raw[i * 3 + 1];
      rgba[p + 2] = raw[i * 3 + 2];
      rgba[p + 3] = 255;
    } else if (bpp === 2) {
      const g = raw[i * 2];
      rgba[p] = g;
      rgba[p + 1] = g;
      rgba[p + 2] = g;
      rgba[p + 3] = raw[i * 2 + 1];
    } else {
      const g = raw[i];
      rgba[p] = g;
      rgba[p + 1] = g;
      rgba[p + 2] = g;
      rgba[p + 3] = 255;
    }
  }
  return { width, height, colorType, rgba, preservedChunks };
}

function encodePngRgba(width: number, height: number, rgba: Uint8Array, extraChunks: { type: string; data: Uint8Array }[] = []): Uint8Array {
  const sig = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = new Uint8Array(13);
  ihdr[0] = (width >>> 24) & 0xff;
  ihdr[1] = (width >>> 16) & 0xff;
  ihdr[2] = (width >>> 8) & 0xff;
  ihdr[3] = width & 0xff;
  ihdr[4] = (height >>> 24) & 0xff;
  ihdr[5] = (height >>> 16) & 0xff;
  ihdr[6] = (height >>> 8) & 0xff;
  ihdr[7] = height & 0xff;
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0; // deflate
  ihdr[11] = 0; // adaptive filter
  ihdr[12] = 0; // non-interlaced

  const stride = width * 4;
  const scanlines = new Uint8Array(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    scanlines[y * (stride + 1)] = 0; // Filter None
    scanlines.set(rgba.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1);
  }
  const compressed = deflateSync(scanlines, { level: 6 });

  const chunks: Uint8Array[] = [sig, makePngChunk("IHDR", ihdr), makePngChunk("IDAT", compressed)];
  for (const chunk of extraChunks) {
    chunks.push(makePngChunk(chunk.type, chunk.data));
  }
  chunks.push(makePngChunk("IEND", new Uint8Array(0)));
  return concatBytes(...chunks);
}

function blendPixel(rgba: Uint8Array, width: number, height: number, x: number, y: number, r: number, g: number, b: number, a: number) {
  if (x < 0 || y < 0 || x >= width || y >= height) return;
  const idx = (y * width + x) * 4;
  const alpha = Math.max(0, Math.min(1, a));
  const inv = 1 - alpha;
  rgba[idx] = Math.round(r * alpha + rgba[idx] * inv);
  rgba[idx + 1] = Math.round(g * alpha + rgba[idx + 1] * inv);
  rgba[idx + 2] = Math.round(b * alpha + rgba[idx + 2] * inv);
  rgba[idx + 3] = Math.round(Math.min(255, rgba[idx + 3] + alpha * (255 - rgba[idx + 3])));
}

/**
 * Stamps a crisp, legible visible pill badge (e.g. `"AI-generated"`) onto the pixel buffer of a PNG image
 * so the visible label literally survives export into PDF, PPTX, and external downloads (W.2).
 */
export function stampVisibleLabelOnPng(
  bytes: Uint8Array,
  rawLabel = "AI-generated",
  options: { placement?: AiExplicitPlacement } = {},
): Uint8Array {
  const decoded = decodePngRgba(bytes);
  if (!decoded) return bytes;

  const { width, height, rgba, preservedChunks } = decoded;
  if (width < 16 || height < 16) return bytes;
  // Normalize label to renderable ASCII bitmap characters (fall back to "AI-generated" for non-ASCII strings).
  const asciiOnly = rawLabel.replace(/[^\x20-\x7e]/g, "").trim();
  const label = asciiOnly.length >= 2 ? asciiOnly.slice(0, 28) : "AI-generated";

  // Automatically pick scale so the pill badge fits cleanly on both small (64px) and high-res (1536px) images.
  const charStep = 6; // 5px glyph + 1px spacing
  const baseTextWidth = label.length * charStep - 1;
  const maxAllowedWidth = Math.max(12, width - 8);
  let scale = Math.max(1, Math.min(3, Math.floor(width / 260)));
  while (scale > 1 && (baseTextWidth + 12) * scale > maxAllowedWidth) scale--;

  const padX = Math.max(3, 5 * scale);
  const padY = Math.max(2, 3 * scale);
  const textW = baseTextWidth * scale;
  const textH = 7 * scale;
  const boxW = Math.min(width, textW + padX * 2);
  const boxH = Math.min(height, textH + padY * 2);
  const margin = Math.min(Math.max(2, 8 * scale), Math.floor(Math.min(width - boxW, height - boxH) / 2));

  const placement = options.placement ?? "bottom-right";
  const isLeft = placement === "bottom-left" || placement === "top-left";
  const isTop = placement === "top-right" || placement === "top-left" || placement === "top-banner";
  const boxX = Math.max(0, isLeft ? margin : width - boxW - margin);
  const boxY = Math.max(0, isTop ? margin : height - boxH - margin);
  const radius = Math.min(Math.floor(boxH / 2), Math.max(2, 3 * scale));

  // Draw rounded translucent dark pill with subtle light hairline border.
  for (let dy = 0; dy < boxH; dy++) {
    for (let dx = 0; dx < boxW; dx++) {
      let cx = dx;
      let cy = dy;
      let inside = true;
      let border = dy === 0 || dy === boxH - 1 || dx === 0 || dx === boxW - 1;
      if (dx < radius && dy < radius) {
        cx = radius - 1 - dx;
        cy = radius - 1 - dy;
        const d2 = cx * cx + cy * cy;
        inside = d2 <= radius * radius;
        border = inside && d2 >= (radius - 1) * (radius - 1);
      } else if (dx >= boxW - radius && dy < radius) {
        cx = dx - (boxW - radius);
        cy = radius - 1 - dy;
        const d2 = cx * cx + cy * cy;
        inside = d2 <= radius * radius;
        border = inside && d2 >= (radius - 1) * (radius - 1);
      } else if (dx < radius && dy >= boxH - radius) {
        cx = radius - 1 - dx;
        cy = dy - (boxH - radius);
        const d2 = cx * cx + cy * cy;
        inside = d2 <= radius * radius;
        border = inside && d2 >= (radius - 1) * (radius - 1);
      } else if (dx >= boxW - radius && dy >= boxH - radius) {
        cx = dx - (boxW - radius);
        cy = dy - (boxH - radius);
        const d2 = cx * cx + cy * cy;
        inside = d2 <= radius * radius;
        border = inside && d2 >= (radius - 1) * (radius - 1);
      }
      if (!inside) continue;
      if (border) {
        blendPixel(rgba, width, height, boxX + dx, boxY + dy, 255, 255, 255, 0.55);
      } else {
        blendPixel(rgba, width, height, boxX + dx, boxY + dy, 15, 23, 42, 0.84);
      }
    }
  }

  // Render crisp white bitmap text inside the pill if the image is wide enough.
  if (width >= 20 && height >= 10) {
    const startX = boxX + Math.max(1, Math.floor((boxW - textW) / 2));
    const startY = boxY + Math.max(1, Math.floor((boxH - textH) / 2));
    for (let ci = 0; ci < label.length; ci++) {
      const ch = label[ci];
      const glyph = FONT_5X7[ch] ?? FONT_5X7[ch.toUpperCase()] ?? FONT_5X7[" "];
      const gx = startX + ci * charStep * scale;
      for (let row = 0; row < 7; row++) {
        const line = glyph[row];
        for (let col = 0; col < 5; col++) {
          if (line[col] !== "1") continue;
          for (let sy = 0; sy < scale; sy++) {
            for (let sx = 0; sx < scale; sx++) {
              blendPixel(rgba, width, height, gx + col * scale + sx, startY + row * scale + sy, 255, 255, 255, 0.98);
            }
          }
        }
      }
    }
  }

  return encodePngRgba(width, height, rgba, preservedChunks);
}

/* ---- 2. Pure-TypeScript OOXML ZIP Reader & Writer (PPTX / DOCX / XLSX) ---- */

export function isZipBytes(bytes: Uint8Array): boolean {
  return bytes.byteLength >= 22 && bytes[0] === 0x50 && bytes[1] === 0x4b && (bytes[2] === 0x03 || bytes[2] === 0x05);
}

interface ZipEntry {
  name: string;
  method: number;
  crc: number;
  compressed: Uint8Array;
  uncompressedSize: number;
  modTime: number;
  modDate: number;
}

function readZipEntries(bytes: Uint8Array): ZipEntry[] | undefined {
  if (!isZipBytes(bytes)) return undefined;
  // Locate End of Central Directory (signature 0x06054b50) from the tail.
  const minEocd = Math.max(0, bytes.byteLength - 65557);
  let eocdOffset = -1;
  for (let i = bytes.byteLength - 22; i >= minEocd; i--) {
    if (bytes[i] === 0x50 && bytes[i + 1] === 0x4b && bytes[i + 2] === 0x05 && bytes[i + 3] === 0x06) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) return undefined;

  const entryCount = readU16le(bytes, eocdOffset + 10);
  const cdSize = readU32le(bytes, eocdOffset + 12);
  const cdOffset = readU32le(bytes, eocdOffset + 16);
  if (entryCount > MAX_ZIP_ENTRIES) return undefined;
  if (cdOffset + cdSize > bytes.byteLength) return undefined;

  const entries: ZipEntry[] = [];
  let cursor = cdOffset;
  for (let i = 0; i < entryCount && cursor + 46 <= cdOffset + cdSize; i++) {
    if (readU32le(bytes, cursor) !== 0x02014b50) return undefined;
    const method = readU16le(bytes, cursor + 10);
    const modTime = readU16le(bytes, cursor + 12);
    const modDate = readU16le(bytes, cursor + 14);
    const crc = readU32le(bytes, cursor + 16);
    const compSize = readU32le(bytes, cursor + 20);
    const uncompSize = readU32le(bytes, cursor + 24);
    const nameLen = readU16le(bytes, cursor + 28);
    const extraLen = readU16le(bytes, cursor + 30);
    const commentLen = readU16le(bytes, cursor + 32);
    const localHeaderOff = readU32le(bytes, cursor + 42);
    if (cursor + 46 + nameLen + extraLen + commentLen > cdOffset + cdSize) return undefined;
    const name = textDecoder.decode(bytes.subarray(cursor + 46, cursor + 46 + nameLen));
    cursor += 46 + nameLen + extraLen + commentLen;

    if (localHeaderOff + 30 > bytes.byteLength || readU32le(bytes, localHeaderOff) !== 0x04034b50) return undefined;
    const lNameLen = readU16le(bytes, localHeaderOff + 26);
    const lExtraLen = readU16le(bytes, localHeaderOff + 28);
    const dataStart = localHeaderOff + 30 + lNameLen + lExtraLen;
    if (dataStart + compSize > bytes.byteLength) return undefined;
    entries.push({
      name,
      method,
      crc,
      compressed: bytes.subarray(dataStart, dataStart + compSize),
      uncompressedSize: uncompSize,
      modTime,
      modDate,
    });
  }
  return entries;
}

function inflateZipEntry(entry: ZipEntry, maxBytes = MAX_ZIP_ENTRY_UNCOMPRESSED): Uint8Array | undefined {
  if (entry.uncompressedSize > maxBytes) return undefined;
  if (entry.method === 0) {
    return entry.compressed.byteLength <= maxBytes ? entry.compressed : undefined;
  }
  if (entry.method === 8) {
    try {
      return Uint8Array.from(inflateRawSync(entry.compressed, { maxOutputLength: maxBytes }));
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function makeZipEntry(name: string, data: Uint8Array): ZipEntry {
  const compressed = Uint8Array.from(deflateRawSync(data, { level: 6 }));
  return {
    name,
    method: 8,
    crc: crc32(data),
    compressed,
    uncompressedSize: data.byteLength,
    modTime: 0,
    modDate: 0x5821, // 2024-01-01 deterministic DOS date
  };
}

function writeZipEntries(entries: ZipEntry[]): Uint8Array {
  const localParts: Uint8Array[] = [];
  const cdParts: Uint8Array[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = textEncoder.encode(entry.name);
    const lfh = new Uint8Array(30);
    writeU32le(lfh, 0, 0x04034b50);
    writeU16le(lfh, 4, 20); // version needed
    writeU16le(lfh, 6, 0x0800); // UTF-8 filename flag
    writeU16le(lfh, 8, entry.method);
    writeU16le(lfh, 10, entry.modTime);
    writeU16le(lfh, 12, entry.modDate);
    writeU32le(lfh, 14, entry.crc);
    writeU32le(lfh, 18, entry.compressed.byteLength);
    writeU32le(lfh, 22, entry.uncompressedSize);
    writeU16le(lfh, 26, nameBytes.byteLength);
    writeU16le(lfh, 28, 0);
    localParts.push(lfh, nameBytes, entry.compressed);

    const cdh = new Uint8Array(46);
    writeU32le(cdh, 0, 0x02014b50);
    writeU16le(cdh, 4, 20); // version made by
    writeU16le(cdh, 6, 20); // version needed
    writeU16le(cdh, 8, 0x0800); // UTF-8
    writeU16le(cdh, 10, entry.method);
    writeU16le(cdh, 12, entry.modTime);
    writeU16le(cdh, 14, entry.modDate);
    writeU32le(cdh, 16, entry.crc);
    writeU32le(cdh, 20, entry.compressed.byteLength);
    writeU32le(cdh, 24, entry.uncompressedSize);
    writeU16le(cdh, 28, nameBytes.byteLength);
    writeU16le(cdh, 30, 0);
    writeU16le(cdh, 32, 0);
    writeU16le(cdh, 34, 0);
    writeU16le(cdh, 36, 0);
    writeU32le(cdh, 38, 0);
    writeU32le(cdh, 42, offset);
    cdParts.push(cdh, nameBytes);

    offset += lfh.byteLength + nameBytes.byteLength + entry.compressed.byteLength;
  }

  const cdBytes = concatBytes(...cdParts);
  const eocd = new Uint8Array(22);
  writeU32le(eocd, 0, 0x06054b50);
  writeU16le(eocd, 4, 0);
  writeU16le(eocd, 6, 0);
  writeU16le(eocd, 8, entries.length);
  writeU16le(eocd, 10, entries.length);
  writeU32le(eocd, 12, cdBytes.byteLength);
  writeU32le(eocd, 16, offset);
  writeU16le(eocd, 20, 0);

  return concatBytes(...localParts, cdBytes, eocd);
}

const CUSTOM_PROPS_FMTID = "{D5CDD505-2E9C-101B-9397-08002B2CF9AE}";
const CUSTOM_PROPS_REL_TYPE = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/custom-properties";
const CUSTOM_PROPS_CONTENT_TYPE = "application/vnd.openxmlformats-officedocument.custom-properties+xml";

function buildCustomPropsXml(existingXml: string | undefined, props: Record<string, string>): string {
  const retained: { name: string; value: string }[] = [];
  if (existingXml) {
    const propRegex = /<property\b[^>]*\bname="([^"]+)"[^>]*>[\s\S]*?<vt:lpwstr>([\s\S]*?)<\/vt:lpwstr>[\s\S]*?<\/property>/gi;
    for (const m of existingXml.matchAll(propRegex)) {
      const name = unescapeXml(m[1]);
      if (!Object.hasOwn(props, name)) {
        retained.push({ name, value: unescapeXml(m[2]) });
      }
    }
  }
  const all = [
    ...retained,
    ...Object.entries(props).map(([name, value]) => ({ name, value })),
  ];
  const items = all.map((p, idx) =>
    `<property fmtid="${CUSTOM_PROPS_FMTID}" pid="${idx + 2}" name="${escapeXml(p.name)}"><vt:lpwstr>${escapeXml(p.value)}</vt:lpwstr></property>`,
  ).join("");
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/custom-properties" xmlns:vt="http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes">${items}</Properties>`;
}

/**
 * Embeds GB 45438-2025 `AIGC`, `C2PA_Provenance`, and `DigitalSourceType` into an OOXML ZIP archive
 * (PPTX / DOCX / XLSX) via `docProps/custom.xml` while preserving all embedded media verbatim.
 */
export function embedOoxmlAiMetadata(bytes: Uint8Array, input: AiProvenanceMetadataInput): Uint8Array {
  const entries = readZipEntries(bytes);
  if (!entries) return bytes;

  const manifest = buildC2paManifestPayload(input);
  const gb = manifest.assertions[2].data;
  const props: Record<string, string> = {
    AIGC: JSON.stringify(gb),
    C2PA_Provenance: JSON.stringify(manifest),
    DigitalSourceType: IPTC_TRAINED_ALGORITHMIC_MEDIA,
    Generator: AI_DISCLOSURE_GENERATOR,
  };

  const byName = new Map(entries.map((entry, index) => [entry.name, index]));
  const existingCustomIdx = byName.get("docProps/custom.xml");
  const existingCustomXml = existingCustomIdx !== undefined
    ? (() => {
      const raw = inflateZipEntry(entries[existingCustomIdx]);
      return raw ? textDecoder.decode(raw) : undefined;
    })()
    : undefined;
  const customXml = buildCustomPropsXml(existingCustomXml, props);
  const customEntry = makeZipEntry("docProps/custom.xml", textEncoder.encode(customXml));
  if (existingCustomIdx !== undefined) {
    entries[existingCustomIdx] = customEntry;
  } else {
    entries.push(customEntry);
  }

  // Register docProps/custom.xml in [Content_Types].xml if present and missing.
  const ctIdx = byName.get("[Content_Types].xml");
  if (ctIdx !== undefined) {
    const rawCt = inflateZipEntry(entries[ctIdx]);
    if (rawCt) {
      let xml = textDecoder.decode(rawCt);
      if (!xml.includes("/docProps/custom.xml")) {
        xml = xml.replace(
          /<\/Types>/i,
          `<Override PartName="/docProps/custom.xml" ContentType="${CUSTOM_PROPS_CONTENT_TYPE}"/></Types>`,
        );
        entries[ctIdx] = makeZipEntry("[Content_Types].xml", textEncoder.encode(xml));
      }
    }
  }

  // Register custom-properties relationship in _rels/.rels if present and missing.
  const relsIdx = byName.get("_rels/.rels");
  if (relsIdx !== undefined) {
    const rawRels = inflateZipEntry(entries[relsIdx]);
    if (rawRels) {
      let xml = textDecoder.decode(rawRels);
      if (!xml.includes("docProps/custom.xml")) {
        let maxRid = 0;
        for (const m of xml.matchAll(/Id="rId(\d+)"/gi)) {
          const n = Number(m[1]);
          if (n > maxRid) maxRid = n;
        }
        xml = xml.replace(
          /<\/Relationships>/i,
          `<Relationship Id="rId${maxRid + 1}" Type="${CUSTOM_PROPS_REL_TYPE}" Target="docProps/custom.xml"/></Relationships>`,
        );
        entries[relsIdx] = makeZipEntry("_rels/.rels", textEncoder.encode(xml));
      }
    }
  }

  return writeZipEntries(entries);
}

/**
 * Inspects an OOXML ZIP archive (PPTX / DOCX / XLSX) for both document-level `docProps/custom.xml`
 * AI disclosure properties AND embedded media (`ppt/media/*`, `word/media/*`, `xl/media/*`).
 */
export function inspectOoxmlAiMetadata(bytes: Uint8Array): AiProvenanceInspection {
  const result = emptyInspection();
  const entries = readZipEntries(bytes);
  if (!entries) return result;

  let embeddedMediaCount = 0;
  let inspectedMediaEntries = 0;
  let totalInflatedBytes = 0;
  // Inspect document-level custom properties first so document-level serviceProviderCode/metadata takes precedence over embedded media defaults.
  const ordered = [
    ...entries.filter((e) => e.name === "docProps/custom.xml"),
    ...entries.filter((e) => e.name !== "docProps/custom.xml"),
  ];
  for (const entry of ordered) {
    const remainingBudget = MAX_OOXML_TOTAL_INFLATED - totalInflatedBytes;
    if (remainingBudget <= 0) break;
    const entryBudget = Math.min(MAX_ZIP_ENTRY_UNCOMPRESSED, remainingBudget);

    if (entry.name === "docProps/custom.xml") {
      const raw = inflateZipEntry(entry, entryBudget);
      if (!raw) continue;
      totalInflatedBytes += raw.byteLength;
      const xml = textDecoder.decode(raw);
      const propRegex = /<property\b[^>]*\bname="([^"]+)"[^>]*>[\s\S]*?<vt:lpwstr>([\s\S]*?)<\/vt:lpwstr>[\s\S]*?<\/property>/gi;
      for (const m of xml.matchAll(propRegex)) {
        const name = unescapeXml(m[1]);
        const value = unescapeXml(m[2]);
        if (name === "AIGC") {
          try {
            const parsed = JSON.parse(value);
            if (parsed && typeof parsed === "object" && String(parsed.Label) === "1") {
              mergeGb45438Into(result, parsed);
            }
          } catch {
            // ignore malformed
          }
        } else if (name === "C2PA_Provenance" || name === "C2PA") {
          try {
            mergeC2paManifestInto(result, JSON.parse(value) as Record<string, unknown>);
          } catch {
            if (!result.standards.includes("c2pa")) result.standards.push("c2pa");
            result.containsAiGenerated = true;
          }
        } else if (name === "DigitalSourceType" && /trainedAlgorithmicMedia/i.test(value)) {
          result.details.iptcDigitalSourceType = value;
          if (!result.standards.includes("iptc_xmp")) result.standards.push("iptc_xmp");
          result.containsAiGenerated = true;
        }
      }
    } else if (/^(?:ppt|word|xl)\/media\/.+/i.test(entry.name) || /^media\/.+/i.test(entry.name)) {
      if (inspectedMediaEntries >= MAX_OOXML_MEDIA_ENTRIES) continue;
      inspectedMediaEntries++;
      const raw = inflateZipEntry(entry, entryBudget);
      if (!raw) continue;
      totalInflatedBytes += raw.byteLength;
      const child = inspectCoreAiProvenance(raw, undefined, entry.name);
      if (child.containsAiGenerated) {
        embeddedMediaCount++;
        child.details.sources = [entry.name];
        mergeInspections(result, child);
      }
    }
  }
  if (embeddedMediaCount > 0) result.details.embeddedMediaCount = embeddedMediaCount;
  return result;
}

/* ---- 3. Integrity Digest & Unified Server Embed / Inspect ---- */

/** Computes a deterministic HMAC-SHA256 integrity digest for the C2PA manifest claim. */
export function computeDisclosureDigest(input: AiProvenanceMetadataInput, secret = "open-workspace-c2pa-v1"): string {
  const gb = buildGb45438Payload(input);
  const payload = JSON.stringify({
    generator: AI_DISCLOSURE_GENERATOR,
    modelUse: input.modelUse,
    generatedAt: input.generatedAt,
    humanEdited: Boolean(input.humanEdited),
    produceId: gb.ProduceID,
    provider: gb.ContentProducer,
  });
  return `hmac-sha256:${createHmac("sha256", secret).update(payload).digest("hex")}`;
}

export interface EmbedAiProvenanceOptions {
  mediaType?: string;
  filename?: string;
  /** When false, skips implicit metadata embedding while still applying explicit visible stamps/banners when requested. */
  implicitMetadata?: boolean;
  /** When true on PNG images or HTML, composites the visible corner badge or published banner (W.2). */
  stampVisibleLabel?: boolean;
  explicitLabel?: string;
  explicitPlacement?: AiExplicitPlacement;
  hmacSecret?: string;
}

/**
 * Stamps implicit C2PA + China GB 45438-2025 + IPTC/XMP provenance metadata (and optional visible PNG
 * corner label / HTML banner) into supported media, document, audio, and HTML formats.
 */
export function embedAiProvenance(
  bytes: Uint8Array,
  input: AiProvenanceMetadataInput,
  options: EmbedAiProvenanceOptions = {},
): Uint8Array {
  const includeImplicit = options.implicitMetadata !== false;
  const enriched: AiProvenanceMetadataInput = {
    ...input,
    produceId: input.produceId ?? randomUUID(),
    propagateId: input.propagateId ?? randomUUID(),
    ...(options.mediaType && !input.mediaType ? { mediaType: options.mediaType } : {}),
  };
  enriched.signatureDigest = input.signatureDigest ?? computeDisclosureDigest(enriched, options.hmacSecret);

  if (isPngBytes(bytes)) {
    const visuallyStamped = options.stampVisibleLabel
      ? stampVisibleLabelOnPng(bytes, options.explicitLabel ?? defaultExplicitLabel(), { placement: options.explicitPlacement })
      : bytes;
    return includeImplicit ? embedPngAiMetadata(visuallyStamped, enriched) : visuallyStamped;
  }

  const lowerMime = (options.mediaType ?? input.mediaType ?? "").toLowerCase();
  const lowerName = (options.filename ?? "").toLowerCase();
  if (lowerMime.includes("html") || lowerName.endsWith(".html") || lowerName.endsWith(".htm")) {
    if (!includeImplicit && !options.stampVisibleLabel) return bytes;
    const html = embedHtmlAiDisclosure(textDecoder.decode(bytes), {
      ...enriched,
      implicitMetadata: includeImplicit,
      explicitBanner: options.stampVisibleLabel,
      explicitLabel: options.explicitLabel,
    });
    return textEncoder.encode(html);
  }

  if (!includeImplicit) return bytes;
  if (isJpegBytes(bytes)) return embedJpegAiMetadata(bytes, enriched);
  if (isWebpBytes(bytes)) return embedWebpAiMetadata(bytes, enriched);
  if (isWavBytes(bytes)) return embedWavAiMetadata(bytes, enriched);
  if (isMp4Bytes(bytes)) return embedMp4AiMetadata(bytes, enriched);
  if (isPdfBytes(bytes)) return embedPdfAiMetadata(bytes, enriched);
  if (isZipBytes(bytes)) return embedOoxmlAiMetadata(bytes, enriched);
  if (isWebmOrOggBytes(bytes)) return embedWebmOrOggAiMetadata(bytes, enriched);
  if (isMp3Bytes(bytes)) return embedMp3AiMetadata(bytes, enriched);
  return bytes;
}

/**
 * Inspects any supported file (PNG, JPEG, WebP, WAV, MP3, MP4/M4A, WebM/OGG, PDF, PPTX/DOCX/XLSX, HTML)
 * for incoming C2PA, China GB 45438-2025, or IPTC/XMP AI provenance metadata (W.4).
 */
export function inspectAiProvenance(bytes: Uint8Array, mediaType?: string, filename?: string): AiProvenanceInspection {
  if (!bytes || bytes.byteLength === 0 || bytes.byteLength > MAX_AI_INSPECT_BYTES) return emptyInspection();
  if (isZipBytes(bytes)) return inspectOoxmlAiMetadata(bytes);
  return inspectCoreAiProvenance(bytes, mediaType, filename);
}

/* ---- 4. Cross-Module `AI_DISCLOSURE_PORT` Token & Contract ---- */

export interface MarkContentInput {
  workspace: string;
  resourceType: string;
  resourceId: string;
  contentKind: AiContentKind;
  modelUse: string;
  standards?: AiProvenanceStandard[];
  humanEdited?: boolean;
  sourceOrigin?: AiSourceOrigin;
  explicitLabel?: string;
  details?: Record<string, unknown>;
}

export interface InspectAndRecordInput {
  workspace: string;
  resourceType: string;
  resourceId: string;
  bytes: Uint8Array;
  mediaType?: string;
  filename?: string;
  sourceOrigin?: AiSourceOrigin;
}

export interface StampMediaInput {
  workspace: string;
  bytes: Uint8Array;
  mediaType?: string;
  filename?: string;
  contentKind: AiContentKind;
  modelUse: string;
  humanEdited?: boolean;
  locale?: string;
  /** Override whether visible corner label is stamped (defaults to effective policy explicitEnabled for images). */
  forceVisibleLabel?: boolean;
  /** Optional resource to record provenance against in the disclosure audit table. */
  resourceType?: string;
  resourceId?: string;
  sourceOrigin?: AiSourceOrigin;
}

export interface AiDisclosurePort {
  /** Reads the organization's effective AI disclosure policy with G9 jurisdiction rules & locks applied. */
  effectivePolicy(workspace: string): Promise<EffectiveAiDisclosurePolicy>;
  /** Reads a person's own-view badge preference (`hideBadgesOwnView`); NEVER applies to content addressed to others. */
  userPreferences(workspace: string, userId: string): Promise<AiDisclosureUserPreferences>;
  /** Stamps implicit provenance (C2PA + GB 45438) and optional visible label onto generated/exported bytes per policy. */
  stampMedia(input: StampMediaInput): Promise<{ bytes: Uint8Array; standards: AiProvenanceStandard[]; explicitApplied: boolean; explicitLabel?: string }>;
  /** Inspects incoming bytes for C2PA / GB 45438 / IPTC provenance and persists a disclosure record when detected. */
  inspectAndRecord(input: InspectAndRecordInput): Promise<AiProvenanceInspection>;
  /** Records a privacy-safe disclosure entry by `modelUse` (NEVER recording `userId` or person name). */
  recordDisclosure(input: MarkContentInput): Promise<AiDisclosureRecord>;
  /** Copies existing disclosure records from one resource (e.g. Drive file) to another (e.g. `drive.file.copy`). */
  copyDisclosure(workspace: string, resourceType: string, fromResourceId: string, toResourceId: string): Promise<void>;
  /** Marks a resource's provenance record as human-edited while keeping full AI history intact (W.2/W.3). */
  markHumanEdited(workspace: string, resourceType: string, resourceId: string, blockKey?: string): Promise<void>;
  /** Records an inline AI-written text mark on a document/presentation/sheet block that clears on human edit. */
  recordTextMark(workspace: string, mark: Omit<AiTextMark, "id" | "humanEdited" | "humanEditedAt">): Promise<AiTextMark>;
  /** Marks one or all AI text blocks of a file as human-edited (visual mark clears while history remains). */
  markTextEdited(workspace: string, fileId: string, blockKey?: string): Promise<AiTextMark[]>;
  /** Lists AI text marks (both active visual marks and historical human-edited records) for a file. */
  listTextMarks(workspace: string, fileId: string): Promise<AiTextMark[]>;
  /** Summarizes AI disclosure status for a batch of resource IDs (for Drive list, Chat cards, Mail attachments). */
  summariesFor(workspace: string, resourceType: string, resourceIds: readonly string[]): Promise<Map<string, FileAiDisclosureSummary>>;
}

export const AI_DISCLOSURE_PORT = token<AiDisclosurePort>(
  "models.ai-disclosure",
  "jurisdiction-aware AI content disclosure policy, C2PA/GB45438 stamping, incoming inspection, and provenance records",
);

export type {
  AiContentKind,
  AiDisclosurePolicy,
  AiDisclosureRecord,
  AiDisclosureUserPreferences,
  AiProvenanceInspection,
  AiProvenanceMetadataInput,
  AiProvenanceStandard,
  AiSourceOrigin,
  AiTextMark,
  EffectiveAiDisclosurePolicy,
  FileAiDisclosureSummary,
};
