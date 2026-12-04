import { WorkspaceError } from "@open-workspace/core/errors";
import type { ImageShape } from "@open-workspace/server-core/models";

/*
 * Illustrations for slides and images for documents (BP19; GEN-009, GEN-011, GEN-012). Pure helpers for prompt
 * composition, strict binary validation (MIME, magic bytes, size and intrinsic dimensions), alt-text and filename
 * sanitization, and non-overflowing placement in Slides and Docs. No model or file I/O lives here.
 */

export const ILLUSTRATION_USE = "office.illustration";
export const ILLUSTRATION_FEATURE = "office.illustrations";

export const MAX_IMAGE_PROMPT = 2_000;
export const MAX_IMAGE_STYLE = 200;
export const MAX_IMAGE_ALT = 200;
export const MAX_IMAGE_CONTEXT = 600;
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_IMAGE_DIMENSION = 16_384;
export const BRIEF_PROMPT_THRESHOLD = 60;

export const allowedImageTypes = ["image/png", "image/jpeg", "image/webp"] as const;
export type AllowedImageType = (typeof allowedImageTypes)[number];

export interface ValidatedImage {
  bytes: Uint8Array;
  mediaType: AllowedImageType;
  width: number;
  height: number;
}

const EXTENSION: Record<AllowedImageType, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
};

const MAX_BASE64_CHARS = Math.ceil(MAX_IMAGE_BYTES * 4 / 3) + 16;

const stripControls = (value: string) =>
  value.replace(/[\u0000-\u001f\u007f\u2028\u2029]/gu, " ").replace(/\s+/g, " ").trim();

/** Sanitizes alt text / image title: single-line plain text without control chars or HTML angle brackets. */
export function sanitizeAlt(value: string | undefined, fallback = "Generated image"): string {
  const cleaned = stripControls(value ?? "").replace(/[<>]/g, "").trim().slice(0, MAX_IMAGE_ALT);
  return cleaned || fallback;
}

/** Builds an ASCII-safe filename with the verified extension for embedded image storage. */
export function safeImageFilename(alt: string, mediaType: AllowedImageType, prefix = "illustration"): string {
  const slug = alt.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48);
  return `${prefix}${slug ? `-${slug}` : ""}.${EXTENSION[mediaType]}`;
}

/** Composes the prompt sent to ModelService.draw from the user's words, optional style and optional slide/doc context. */
export function buildIllustrationPrompt(input: {
  kind: "slide" | "doc";
  prompt: string;
  style?: string;
  context?: string;
}): string {
  const description = stripControls(input.prompt);
  if (!description) throw new WorkspaceError("invalid_input", "Describe the picture to create.");
  if (description.length > MAX_IMAGE_PROMPT) {
    throw new WorkspaceError("invalid_input", `The picture description is at most ${MAX_IMAGE_PROMPT} characters long.`);
  }
  const style = input.style ? stripControls(input.style) : "";
  if (style.length > MAX_IMAGE_STYLE) {
    throw new WorkspaceError("invalid_input", `Style guidance is at most ${MAX_IMAGE_STYLE} characters long.`);
  }
  const context = input.context ? stripControls(input.context).slice(0, MAX_IMAGE_CONTEXT) : "";
  const parts = [
    description,
    style ? `Style: ${style}.` : "",
    context ? `Context from the ${input.kind === "slide" ? "slide" : "document"}: ${context}` : "",
  ].filter(Boolean);
  return parts.join(" ");
}

function readUint16BE(bytes: Uint8Array, offset: number) {
  return (bytes[offset] << 8) | bytes[offset + 1];
}

function readUint32BE(bytes: Uint8Array, offset: number) {
  return ((bytes[offset] << 24) | (bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3]) >>> 0;
}

function readUint16LE(bytes: Uint8Array, offset: number) {
  return bytes[offset] | (bytes[offset + 1] << 8);
}

function readUint24LE(bytes: Uint8Array, offset: number) {
  return bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16);
}

function parsePng(bytes: Uint8Array): { width: number; height: number } | undefined {
  // PNG signature (8 bytes) + IHDR length (4) + "IHDR" (4) + width (4) + height (4) = 24 bytes.
  if (bytes.byteLength < 24) return undefined;
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  for (let i = 0; i < sig.length; i++) if (bytes[i] !== sig[i]) return undefined;
  if (bytes[12] !== 0x49 || bytes[13] !== 0x48 || bytes[14] !== 0x44 || bytes[15] !== 0x52) return undefined;
  return { width: readUint32BE(bytes, 16), height: readUint32BE(bytes, 20) };
}

function parseJpeg(bytes: Uint8Array): { width: number; height: number } | undefined {
  if (bytes.byteLength < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff) return undefined;
  let offset = 2;
  while (offset + 3 < bytes.byteLength) {
    if (bytes[offset] !== 0xff) return undefined;
    while (offset < bytes.byteLength && bytes[offset] === 0xff) offset++;
    if (offset >= bytes.byteLength) return undefined;
    const marker = bytes[offset++];
    // Standalone markers without length field (SOI, EOI, RST0-RST7, TEM).
    if (marker === 0xd9 || marker === 0xda) break;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
    if (offset + 2 > bytes.byteLength) return undefined;
    const length = readUint16BE(bytes, offset);
    if (length < 2 || offset + length > bytes.byteLength) return undefined;
    // Start of Frame markers holding image dimensions (excluding DHT 0xC4, JPG 0xC8, DAC 0xCC).
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (length < 7 || offset + 7 > bytes.byteLength) return undefined;
      return { height: readUint16BE(bytes, offset + 3), width: readUint16BE(bytes, offset + 5) };
    }
    offset += length;
  }
  return undefined;
}

function parseWebp(bytes: Uint8Array): { width: number; height: number } | undefined {
  if (bytes.byteLength < 30) return undefined;
  // "RIFF" .... "WEBP"
  if (bytes[0] !== 0x52 || bytes[1] !== 0x49 || bytes[2] !== 0x46 || bytes[3] !== 0x46) return undefined;
  if (bytes[8] !== 0x57 || bytes[9] !== 0x45 || bytes[10] !== 0x42 || bytes[11] !== 0x50) return undefined;
  const tag = String.fromCharCode(bytes[12], bytes[13], bytes[14], bytes[15]);
  if (tag === "VP8 " && bytes.byteLength >= 30 && bytes[23] === 0x9d && bytes[24] === 0x01 && bytes[25] === 0x2a) {
    return { width: readUint16LE(bytes, 26) & 0x3fff, height: readUint16LE(bytes, 28) & 0x3fff };
  }
  if (tag === "VP8L" && bytes.byteLength >= 25 && bytes[20] === 0x2f) {
    const bits = bytes[21] | (bytes[22] << 8) | (bytes[23] << 16) | (bytes[24] << 24);
    return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
  }
  if (tag === "VP8X" && bytes.byteLength >= 30) {
    return { width: readUint24LE(bytes, 24) + 1, height: readUint24LE(bytes, 27) + 1 };
  }
  return undefined;
}

function detectImage(bytes: Uint8Array): { mediaType: AllowedImageType; width: number; height: number } | undefined {
  const png = parsePng(bytes);
  if (png) return { mediaType: "image/png", ...png };
  const jpeg = parseJpeg(bytes);
  if (jpeg) return { mediaType: "image/jpeg", ...jpeg };
  const webp = parseWebp(bytes);
  if (webp) return { mediaType: "image/webp", ...webp };
  return undefined;
}

const normalizeMediaType = (raw: string | undefined): string => {
  const base = (raw ?? "").split(";", 1)[0].trim().toLowerCase();
  return base === "image/jpg" ? "image/jpeg" : base;
};

/**
 * Validates raw image bytes returned by a model or submitted by a caller: enforces size bounds, allowed raster
 * media types (PNG, JPEG, WebP — never SVG), magic-byte signature verification and sane pixel dimensions.
 */
export function validateImageBytes(
  bytes: Uint8Array,
  declaredMediaType?: string,
  errorCode: "invalid_input" | "unavailable" = "invalid_input",
): ValidatedImage {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0) {
    throw new WorkspaceError(errorCode, "The image is empty.");
  }
  if (bytes.byteLength > MAX_IMAGE_BYTES) {
    throw new WorkspaceError(errorCode, `Images are at most ${Math.floor(MAX_IMAGE_BYTES / (1024 * 1024))} MB.`);
  }
  const declared = declaredMediaType ? normalizeMediaType(declaredMediaType) : "";
  if (declared && !(allowedImageTypes as readonly string[]).includes(declared)) {
    throw new WorkspaceError(errorCode, `Unsupported image format ${declared}. Only PNG, JPEG and WebP images are allowed.`);
  }
  const detected = detectImage(bytes);
  if (!detected) {
    throw new WorkspaceError(errorCode, "The image bytes are not a valid PNG, JPEG or WebP picture.");
  }
  if (declared && declared !== detected.mediaType) {
    throw new WorkspaceError(errorCode, `Image content (${detected.mediaType}) does not match declared mediaType (${declared}).`);
  }
  if (detected.width <= 0 || detected.height <= 0 || detected.width > MAX_IMAGE_DIMENSION || detected.height > MAX_IMAGE_DIMENSION) {
    throw new WorkspaceError(errorCode, `Image dimensions must be between 1 and ${MAX_IMAGE_DIMENSION} pixels.`);
  }
  return { bytes, ...detected };
}

/**
 * Decodes and validates a base64-encoded image from a capability input. Rejects URLs and data URIs so placement
 * never fetches external hosts or embeds unvalidated inline schemes.
 */
export function decodeImageInput(data: string, declaredMediaType: string): ValidatedImage {
  if (typeof data !== "string" || !data.trim()) {
    throw new WorkspaceError("invalid_input", "Image data must be a non-empty base64 string.");
  }
  if (/^(?:https?:|data:|file:|ftp:)/i.test(data.trim())) {
    throw new WorkspaceError("invalid_input", "External URLs and data URIs are not accepted: pass raw base64 PNG, JPEG or WebP bytes.");
  }
  const compact = data.replace(/\s+/g, "");
  if (compact.length > MAX_BASE64_CHARS) {
    throw new WorkspaceError("invalid_input", `Images are at most ${Math.floor(MAX_IMAGE_BYTES / (1024 * 1024))} MB.`);
  }
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(compact) || compact.length % 4 === 1) {
    throw new WorkspaceError("invalid_input", "Image data must be valid base64.");
  }
  const bytes = Uint8Array.from(Buffer.from(compact, "base64"));
  return validateImageBytes(bytes, declaredMediaType, "invalid_input");
}

/** Default shape for an illustration when the caller omits one. */
export const defaultShape = (kind: "slide" | "doc"): ImageShape => kind === "slide" ? "landscape" : "square";

export interface Box { left: number; top: number; width: number; height: number }

/**
 * Computes a clean, non-overflowing position and size for an image on a slide canvas.
 * Preserves the image's intrinsic aspect ratio unless the caller passes both width and height, and clamps every
 * coordinate inside the slide's `[0, page.width] × [0, page.height]` bounds.
 */
export function fitSlideImageBox(
  page: { width: number; height: number },
  image: { width: number; height: number },
  requested?: Partial<Box>,
  occupied: readonly Box[] = [],
): Box {
  const pageWidth = Math.max(100, page.width);
  const pageHeight = Math.max(100, page.height);
  const ratio = image.width / image.height;
  const margin = Math.min(36, Math.round(Math.min(pageWidth, pageHeight) * 0.06));
  const minSide = 24;

  let width: number;
  let height: number;
  if (requested?.width !== undefined && requested?.height !== undefined) {
    width = Math.min(pageWidth, Math.max(minSide, requested.width));
    height = Math.min(pageHeight, Math.max(minSide, requested.height));
  } else if (requested?.width !== undefined) {
    width = Math.min(pageWidth, Math.max(minSide, requested.width));
    height = width / ratio;
    if (height > pageHeight) { height = pageHeight; width = Math.max(minSide, height * ratio); }
  } else if (requested?.height !== undefined) {
    height = Math.min(pageHeight, Math.max(minSide, requested.height));
    width = height * ratio;
    if (width > pageWidth) { width = pageWidth; height = Math.max(minSide, width / ratio); }
  } else {
    const maxW = Math.max(minSide, pageWidth * 0.52);
    const maxH = Math.max(minSide, pageHeight * 0.58);
    const scale = Math.min(maxW / image.width, maxH / image.height);
    width = Math.max(minSide, image.width * scale);
    height = Math.max(minSide, image.height * scale);
  }

  let left: number;
  let top: number;
  if (requested?.left !== undefined || requested?.top !== undefined) {
    left = requested.left ?? (pageWidth - width) / 2;
    top = requested.top ?? (pageHeight - height) / 2;
  } else {
    // When existing text sits in the left half of the slide, place the illustration cleanly on the right half.
    const leftOccupied = occupied.some((box) => box.width > 0 && box.height > 0 && box.left < pageWidth * 0.45 && box.top > pageHeight * 0.2);
    left = leftOccupied ? pageWidth - width - margin : (pageWidth - width) / 2;
    const titleBottom = occupied.reduce((max, box) => box.top < pageHeight * 0.28 ? Math.max(max, box.top + box.height) : max, 0);
    const areaTop = titleBottom > 0 ? Math.min(pageHeight - height - margin, titleBottom + 16) : (pageHeight - height) / 2;
    top = Math.max(margin, areaTop);
  }

  const clampedWidth = Math.round(Math.min(pageWidth, Math.max(minSide, width)));
  const clampedHeight = Math.round(Math.min(pageHeight, Math.max(minSide, height)));
  const clampedLeft = Math.round(Math.min(Math.max(0, left), Math.max(0, pageWidth - clampedWidth)));
  const clampedTop = Math.round(Math.min(Math.max(0, top), Math.max(0, pageHeight - clampedHeight)));
  return { left: clampedLeft, top: clampedTop, width: clampedWidth, height: clampedHeight };
}

/**
 * Computes clean inline image dimensions for a document (Doc or Smart Doc), preserving intrinsic aspect ratio when
 * either width or height is omitted and clamping to the readable page column.
 */
export function fitDocImageSize(
  image: { width: number; height: number },
  requested?: { width?: number; height?: number },
): { width: number; height: number } {
  const minSide = 24;
  const maxWidth = 600;
  const maxHeight = 600;
  const ratio = image.width / image.height;

  let width: number;
  let height: number;
  if (requested?.width !== undefined && requested?.height !== undefined) {
    width = Math.min(maxWidth, Math.max(minSide, requested.width));
    height = Math.min(maxHeight, Math.max(minSide, requested.height));
  } else if (requested?.width !== undefined) {
    width = Math.min(maxWidth, Math.max(minSide, requested.width));
    height = Math.min(maxHeight, Math.max(minSide, width / ratio));
  } else if (requested?.height !== undefined) {
    height = Math.min(maxHeight, Math.max(minSide, requested.height));
    width = Math.min(maxWidth, Math.max(minSide, height * ratio));
  } else {
    const defaultMaxW = 480;
    const defaultMaxH = 360;
    const scale = Math.min(defaultMaxW / image.width, defaultMaxH / image.height);
    width = Math.max(minSide, image.width * scale);
    height = Math.max(minSide, image.height * scale);
  }
  return { width: Math.round(width), height: Math.round(height) };
}
