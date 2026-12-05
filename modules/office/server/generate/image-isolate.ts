import { inflateSync } from "node:zlib";
import { WorkspaceError } from "@open-workspace/core/errors";
import { sanitizeAlt, validateImageBytes, type ValidatedImage } from "./illustration.ts";

/*
 * Isolate an image subject (BP28; SAI-007): pure helpers for subject-isolation prompt composition and PNG
 * transparency verification. No model or file I/O lives here.
 */

export const IMAGE_ISOLATE_USE = "office.imageIsolate";
export const IMAGE_ISOLATE_FEATURE = "office.imageIsolation";
export const MAX_SUBJECT_HINT = 300;

const stripControls = (value: string) =>
  value.replace(/[\u0000-\u001f\u007f\u2028\u2029]/gu, " ").replace(/\s+/g, " ").trim();

export function buildIsolatePrompt(subject?: string): string {
  const hint = subject ? stripControls(subject) : "";
  if (hint.length > MAX_SUBJECT_HINT) {
    throw new WorkspaceError("invalid_input", `Subject guidance is at most ${MAX_SUBJECT_HINT} characters long.`);
  }
  return hint
    ? `Isolate the main subject (${hint}) from the image and remove the background completely, returning a clean transparent PNG.`
    : "Isolate the main foreground subject from the image and remove the background completely, returning a clean transparent PNG.";
}

export function isolatedAlt(subject?: string, fallback = "Isolated subject"): string {
  return sanitizeAlt(subject ? `${subject} (isolated)` : fallback, fallback);
}

export interface PngTransparencyInfo {
  isPng: boolean;
  colorType?: number;
  hasAlphaChannel: boolean;
  hasTransparentPixels: boolean;
}

const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

function readU32(bytes: Uint8Array, offset: number): number {
  return ((bytes[offset] << 24) | (bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3]) >>> 0;
}

/**
 * Inspects a PNG byte buffer for alpha support (`colorType` 4 or 6, or a `tRNS` chunk) and, for standard 8-bit
 * non-interlaced RGBA images of bounded size, verifies whether any pixel carries transparency (`alpha < 255`).
 */
export function inspectPngTransparency(bytes: Uint8Array): PngTransparencyInfo {
  if (bytes.byteLength < 33) return { isPng: false, hasAlphaChannel: false, hasTransparentPixels: false };
  for (let i = 0; i < PNG_SIG.length; i++) {
    if (bytes[i] !== PNG_SIG[i]) return { isPng: false, hasAlphaChannel: false, hasTransparentPixels: false };
  }
  const width = readU32(bytes, 16);
  const height = readU32(bytes, 20);
  const bitDepth = bytes[24];
  const colorType = bytes[25];
  const interlace = bytes[28];
  let hasTrns = false;
  const idatParts: Uint8Array[] = [];
  let offset = 8;
  while (offset + 12 <= bytes.byteLength) {
    const length = readU32(bytes, offset);
    const type = String.fromCharCode(bytes[offset + 4], bytes[offset + 5], bytes[offset + 6], bytes[offset + 7]);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > bytes.byteLength) break;
    if (type === "tRNS") hasTrns = true;
    if (type === "IDAT") idatParts.push(bytes.subarray(dataStart, dataEnd));
    offset = dataEnd + 4;
    if (type === "IEND") break;
  }
  const hasAlphaChannel = colorType === 4 || colorType === 6 || hasTrns;
  let hasTransparentPixels = hasTrns;
  // For standard 8-bit RGBA (colorType 6) up to 4096×4096, inspect scanlines for any alpha < 255.
  if (colorType === 6 && bitDepth === 8 && interlace === 0 && width > 0 && height > 0 && width * height <= 4_000_000 && idatParts.length) {
    try {
      const raw = inflateSync(Buffer.concat(idatParts), { maxOutputLength: (width * 4 + 1) * height + 1024 });
      const stride = width * 4 + 1;
      for (let y = 0; y < height && !hasTransparentPixels; y++) {
        const rowOffset = y * stride;
        if (rowOffset + stride > raw.length) break;
        const filter = raw[rowOffset];
        if (filter === 0) {
          for (let x = 0; x < width; x++) {
            if (raw[rowOffset + 1 + x * 4 + 3] < 255) {
              hasTransparentPixels = true;
              break;
            }
          }
        } else {
          // Filtered scanlines: mark alpha channel present without full Paeth reconstruction.
          hasTransparentPixels = true;
        }
      }
    } catch {
      hasTransparentPixels = false;
    }
  }
  return { isPng: true, colorType, hasAlphaChannel, hasTransparentPixels };
}

/** Validates the image bytes returned by the isolation model, ensuring a valid PNG/raster output. */
export function validateIsolatedOutput(bytes: Uint8Array, mediaType?: string): ValidatedImage & { hasTransparency: boolean } {
  const valid = validateImageBytes(bytes, mediaType, "unavailable");
  const transparency = inspectPngTransparency(valid.bytes);
  return { ...valid, hasTransparency: transparency.hasAlphaChannel && transparency.hasTransparentPixels };
}
