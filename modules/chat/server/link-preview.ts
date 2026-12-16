import { createHash } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { Worker } from "node:worker_threads";
import {
  CHAT_LINK_PREVIEW_IMAGE_KEY,
  CHAT_LINK_PREVIEW_IMAGES,
  chatLinkPreviewImageUrl,
  type OutsideLinkPreview,
} from "@open-workspace/chat-contracts";
export { CHAT_LINK_PREVIEW_IMAGE_KEY, CHAT_LINK_PREVIEW_IMAGES, chatLinkPreviewImageUrl, type OutsideLinkPreview };
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { ConfigurationService } from "@open-workspace/server-core/config/service";
import { token, type ServerContext } from "@open-workspace/server-core/module";
import { scanOutsideContent } from "@open-workspace/server-core/prompt-injection";
import type { RegionPolicyService } from "@open-workspace/server-core/region";
import type { BlobStorage } from "@open-workspace/server-core/storage";
import { addressKind, guardedLookup } from "@open-workspace/server-core/subscriptions/webhooks";
import type { ParsedLinkHead, WorkerAnswer } from "./link-preview-worker.ts";
import type { ChatRepository, StoredConversation } from "./repository.ts";
import type { ChatSettings } from "./settings.ts";

/*
 * Outside https link previews for Chat (LK4; CHAT-131, CHAT-132, CHAT-133).
 *
 * Security & privacy invariants:
 * - Only public `https:` URLs are ever fetched (never `http:`, never private/loopback/link-local/metadata IPs).
 * - Every redirect hop (max 3) rechecks scheme, SSRF rules, domain allow/block lists, and REGION_POLICY.
 * - Zero cookies or credentials; 5s timeout; 512 KB HTML cap (`text/html` only); HTML <head> parsed inside a
 *   resource-limited `worker_threads` worker (`link-preview-worker.ts`).
 * - Preview images (PNG/JPEG/WebP/GIF only, never SVG, max 5 MB) are validated and metadata-stripped, stored in
 *   `BLOB_STORAGE` area `chat-link-previews` under a workspace-scoped key, and served through an authenticated
 *   Chat route with `Cache-Control: private, max-age=3600` so readers never contact the outside origin.
 */

export const LINK_PREVIEW_TIMEOUT_MS = 5_000;
export const LINK_PREVIEW_WORKER_TIMEOUT_MS = 2_000;
export const LINK_PREVIEW_MAX_HTML_BYTES = 512 * 1024;
export const LINK_PREVIEW_MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const LINK_PREVIEW_MAX_FAVICON_BYTES = 256 * 1024;
export const LINK_PREVIEW_MAX_REDIRECTS = 3;
export const LINK_PREVIEW_MAX_IMAGE_DIM = 16_384;

const STRICT_PUBLIC_RULES = { privateNetworks: false, loopback: false } as const;

export type PreviewImageExtension = "png" | "jpg" | "webp" | "gif";
const IMAGE_MEDIA_TYPES: Record<PreviewImageExtension, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
};
const ALLOWED_IMAGE_CONTENT_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/webp",
  "image/gif",
]);

/** Low-level single-hop HTTPS response (no redirect following). */
export interface RawOutsideResponse {
  status: number;
  headers: Record<string, string | undefined>;
  body: Buffer;
}

/** Injectable single-hop HTTPS fetcher (used by tests after URL/SSRF/domain/region checks pass). */
export type LinkPreviewTransport = (request: {
  url: string;
  headers: Record<string, string>;
  timeoutMs: number;
  maxBytes: number;
}) => Promise<RawOutsideResponse>;

/** Optional token allowing integration tests to supply a fake HTTPS responder while running all SSRF/policy/worker/blob checks. */
export const LINK_PREVIEW_FETCHER = token<LinkPreviewTransport>(
  "chat.link-preview-fetcher",
  "optional single-hop HTTPS transport for outside link previews (testing stand-in)",
);

export function normalizeDomainList(value: unknown): string[] {
  const raw = Array.isArray(value)
    ? value.map((entry) => String(entry))
    : typeof value === "string"
      ? value.split(/[,\n\s]+/)
      : [];
  return [...new Set(
    raw
      .map((entry) => entry.trim().toLowerCase().replace(/^\*\./, "").replace(/^\.+|\.+$/g, ""))
      .filter(Boolean),
  )];
}

/** True when `hostname` equals `domain` or is a subdomain of `domain`. */
export function domainMatches(hostname: string, domain: string): boolean {
  const host = hostname.trim().toLowerCase().replace(/\.+$/, "");
  const pattern = domain.trim().toLowerCase().replace(/^\*\./, "").replace(/^\.+|\.+$/g, "");
  if (!host || !pattern) return false;
  return host === pattern || host.endsWith(`.${pattern}`);
}

export function domainPermitted(hostname: string, blocked: readonly string[], allowed: readonly string[]): boolean {
  if (blocked.some((entry) => domainMatches(hostname, entry))) return false;
  if (allowed.length > 0 && !allowed.some((entry) => domainMatches(hostname, entry))) return false;
  return true;
}

function hostOf(url: URL): string {
  return url.hostname.replace(/^\[(.*)\]$/, "$1").toLowerCase();
}

function isDisallowedHostname(host: string): boolean {
  if (!host) return true;
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (isIP(host) !== 0 && addressKind(host) !== "public") return true;
  return false;
}

/** Parses and validates a candidate outside URL: strictly `https:`, no credentials, public host, not this workspace's own origin. */
export function parseOutsideHttpsUrl(rawUrl: string, publicUrl?: string): URL | undefined {
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 2048 || /[\u0000-\u001f\u007f]/.test(trimmed)) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "https:") return undefined;
  if (parsed.username || parsed.password) return undefined;
  const host = hostOf(parsed);
  if (isDisallowedHostname(host)) return undefined;
  if (publicUrl) {
    try {
      const ownOrigin = new URL(publicUrl).origin;
      if (parsed.origin === ownOrigin) return undefined;
    } catch {
      // Ignore malformed publicUrl.
    }
  }
  return parsed;
}

/** Default single-hop public HTTPS fetcher using `guardedLookup` (no redirects, no cookies, no socket reuse). */
export function fetchPublicHttpsOnce(request: {
  url: string;
  headers: Record<string, string>;
  timeoutMs: number;
  maxBytes: number;
}): Promise<RawOutsideResponse> {
  return new Promise((resolve, reject) => {
    let url: URL;
    try {
      url = new URL(request.url);
    } catch {
      reject(new Error("Invalid URL."));
      return;
    }
    if (url.protocol !== "https:" || url.username || url.password) {
      reject(new Error("Only public https URLs without credentials are allowed."));
      return;
    }
    const host = hostOf(url);
    if (isDisallowedHostname(host)) {
      reject(new Error(`Refused address ${host}.`));
      return;
    }

    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };

    const made = httpsRequest(url, {
      method: "GET",
      lookup: guardedLookup(STRICT_PUBLIC_RULES),
      timeout: request.timeoutMs,
      agent: false,
      headers: request.headers,
    }, (response: IncomingMessage) => {
      const status = response.statusCode ?? 0;
      const headers: Record<string, string | undefined> = {};
      for (const [name, value] of Object.entries(response.headers)) {
        headers[name.toLowerCase()] = Array.isArray(value) ? value[0] : value;
      }

      // Redirects need only their Location header; drain/destroy immediately without reading a body.
      if (status >= 300 && status < 400 && headers.location) {
        response.destroy();
        finish(() => resolve({ status, headers, body: Buffer.alloc(0) }));
        return;
      }

      const announced = headers["content-length"] ? Number(headers["content-length"]) : undefined;
      if (announced !== undefined && Number.isFinite(announced) && announced > request.maxBytes) {
        response.destroy();
        finish(() => reject(new Error("Response exceeds byte limit.")));
        return;
      }

      const chunks: Buffer[] = [];
      let total = 0;
      response.on("data", (chunk: Buffer) => {
        total += chunk.length;
        if (total > request.maxBytes) {
          response.destroy();
          finish(() => reject(new Error("Response exceeds byte limit.")));
          return;
        }
        chunks.push(chunk);
      });
      response.on("end", () => {
        finish(() => resolve({ status, headers, body: Buffer.concat(chunks, total) }));
      });
      response.on("error", (error) => {
        finish(() => reject(error));
      });
    });

    const timer = setTimeout(() => {
      made.destroy(new Error("Request timed out."));
    }, request.timeoutMs);
    timer.unref?.();

    made.on("timeout", () => made.destroy(new Error("Request timed out.")));
    made.on("error", (error) => finish(() => reject(error)));
    made.end();
  });
}

/** Runs `link-preview-worker.ts` in an isolated worker_threads Worker with strict heap & time limits. */
export async function parseHtmlInWorker(
  html: string,
  baseUrl: string,
  timeoutMs = LINK_PREVIEW_WORKER_TIMEOUT_MS,
  body = false,
): Promise<ParsedLinkHead | undefined> {
  if (!html || Buffer.byteLength(html, "utf8") > LINK_PREVIEW_MAX_HTML_BYTES) return undefined;
  const worker = new Worker(new URL("./link-preview-worker.ts", import.meta.url), {
    workerData: { html, baseUrl, body },
    resourceLimits: { maxOldGenerationSizeMb: 64, maxYoungGenerationSizeMb: 16, stackSizeMb: 4 },
    stdout: true,
    stderr: true,
  });
  worker.stdout.resume();
  worker.stderr.resume();
  try {
    const answer = await new Promise<WorkerAnswer | undefined>((resolve) => {
      let done = false;
      const settle = (value: WorkerAnswer | undefined) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(value);
      };
      const timer = setTimeout(() => settle(undefined), timeoutMs);
      timer.unref?.();
      worker.once("message", (msg: WorkerAnswer) => settle(msg));
      worker.once("error", () => settle(undefined));
      worker.once("exit", () => settle(undefined));
    });
    return answer?.ok ? answer.head : undefined;
  } finally {
    await worker.terminate().catch(() => undefined);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Raster image validation and metadata stripping (PNG / JPEG / WebP / GIF only; NEVER SVG).

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const SAFE_PNG_CHUNKS = new Set(["IHDR", "PLTE", "tRNS", "gAMA", "cHRM", "sRGB", "iCCP", "pHYs", "IDAT", "IEND"]);

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC32_TABLE[(c ^ bytes[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function validDimensions(width: number, height: number, limit: number): boolean {
  return Number.isInteger(width) && Number.isInteger(height)
    && width >= 1 && height >= 1
    && width <= limit && height <= limit;
}

function sanitizePng(bytes: Buffer, limit: number, keepAnimation: boolean): Buffer | undefined {
  if (bytes.length < 33 || !bytes.subarray(0, 8).equals(PNG_SIG)) return undefined;
  const kept: Buffer[] = [PNG_SIG];
  let offset = 8;
  let sawIhdr = false;
  let sawIdat = false;
  let sawIend = false;
  while (offset + 12 <= bytes.length) {
    const length = bytes.readUInt32BE(offset);
    if (length > bytes.length - offset - 12) return undefined;
    const type = bytes.subarray(offset + 4, offset + 8).toString("latin1");
    const chunkEnd = offset + 12 + length;
    const expectedCrc = bytes.readUInt32BE(offset + 8 + length);
    const actualCrc = crc32(bytes.subarray(offset + 4, offset + 8 + length));
    if (expectedCrc !== actualCrc) return undefined;

    if (type === "IHDR") {
      if (sawIhdr || length !== 13) return undefined;
      const width = bytes.readUInt32BE(offset + 8);
      const height = bytes.readUInt32BE(offset + 12);
      if (!validDimensions(width, height, limit)) return undefined;
      sawIhdr = true;
    } else if (type === "IDAT") {
      sawIdat = true;
    }

    if (SAFE_PNG_CHUNKS.has(type) || (keepAnimation && ["acTL", "fcTL", "fdAT"].includes(type))) {
      kept.push(bytes.subarray(offset, chunkEnd));
    }
    offset = chunkEnd;
    if (type === "IEND") {
      sawIend = true;
      break;
    }
  }
  if (!sawIhdr || !sawIdat || !sawIend) return undefined;
  return Buffer.concat(kept);
}

function sanitizeJpeg(bytes: Buffer, limit: number): Buffer | undefined {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return undefined;
  const kept: Buffer[] = [Buffer.from([0xff, 0xd8])];
  let offset = 2;
  let sawSof = false;
  let sawSos = false;
  while (offset + 2 <= bytes.length) {
    if (bytes[offset] !== 0xff) return undefined;
    while (offset < bytes.length && bytes[offset] === 0xff) offset++;
    if (offset >= bytes.length) return undefined;
    const marker = bytes[offset]!;
    offset++;
    if (marker === 0xd9) {
      kept.push(Buffer.from([0xff, 0xd9]));
      break;
    }
    // Standalone markers without length
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      kept.push(Buffer.from([0xff, marker]));
      continue;
    }
    if (offset + 2 > bytes.length) return undefined;
    const segLen = bytes.readUInt16BE(offset);
    if (segLen < 2 || offset + segLen > bytes.length) return undefined;
    const segStart = offset - 2;
    const segEnd = offset + segLen;

    if (marker === 0xda) {
      // SOS: copy header + entropy-coded scan data through EOI (FF D9), dropping trailing data.
      sawSos = true;
      let eoi = -1;
      for (let i = segEnd; i + 1 < bytes.length; i++) {
        if (bytes[i] === 0xff && bytes[i + 1] === 0xd9) {
          eoi = i + 2;
        }
      }
      if (eoi < 0) return undefined;
      kept.push(bytes.subarray(segStart, eoi));
      break;
    }

    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (segLen < 7) return undefined;
      const height = bytes.readUInt16BE(offset + 3);
      const width = bytes.readUInt16BE(offset + 5);
      if (!validDimensions(width, height, limit)) return undefined;
      sawSof = true;
    }

    // Strip EXIF/XMP/IPTC metadata (APP1..APP15: 0xE1..0xEF) and comments (COM: 0xFE).
    const strip = (marker >= 0xe1 && marker <= 0xef) || marker === 0xfe;
    if (!strip) kept.push(bytes.subarray(segStart, segEnd));
    offset = segEnd;
  }
  if (!sawSof || !sawSos) return undefined;
  return Buffer.concat(kept);
}

function sanitizeWebp(bytes: Buffer, limit: number): Buffer | undefined {
  if (bytes.length < 30 || bytes.subarray(0, 4).toString("latin1") !== "RIFF" || bytes.subarray(8, 12).toString("latin1") !== "WEBP") {
    return undefined;
  }
  const riffSize = bytes.readUInt32LE(4);
  const declaredEnd = Math.min(bytes.length, 8 + riffSize);
  if (declaredEnd < 20) return undefined;

  let width = 0;
  let height = 0;
  let offset = 12;
  const chunks: Buffer[] = [];
  let sawFrame = false;
  while (offset + 8 <= declaredEnd) {
    const fourcc = bytes.subarray(offset, offset + 4).toString("latin1");
    const size = bytes.readUInt32LE(offset + 4);
    const padded = size + (size % 2);
    if (offset + 8 + size > declaredEnd) return undefined;
    const chunkEnd = Math.min(declaredEnd, offset + 8 + padded);

    if (fourcc === "VP8 " && size >= 10) {
      width = bytes.readUInt16LE(offset + 14) & 0x3fff;
      height = bytes.readUInt16LE(offset + 16) & 0x3fff;
      sawFrame = true;
    } else if (fourcc === "VP8L" && size >= 5) {
      const bits = bytes.readUInt32LE(offset + 9);
      width = (bits & 0x3fff) + 1;
      height = ((bits >>> 14) & 0x3fff) + 1;
      sawFrame = true;
    } else if (fourcc === "VP8X" && size >= 10) {
      width = bytes.readUIntLE(offset + 12, 3) + 1;
      height = bytes.readUIntLE(offset + 15, 3) + 1;
      // Clear EXIF (bit 3) and XMP (bit 2) flags in VP8X header since those chunks are stripped.
      const copy = Buffer.from(bytes.subarray(offset, chunkEnd));
      copy[8] = copy[8]! & ~0x0c;
      chunks.push(copy);
      sawFrame = true;
      offset = chunkEnd;
      continue;
    }

    // Strip EXIF and XMP metadata chunks.
    if (fourcc !== "EXIF" && fourcc !== "XMP ") {
      chunks.push(bytes.subarray(offset, chunkEnd));
    }
    offset = chunkEnd;
  }

  if (!sawFrame || !validDimensions(width, height, limit)) return undefined;
  const payload = Buffer.concat(chunks);
  const header = Buffer.alloc(12);
  header.write("RIFF", 0, "latin1");
  header.writeUInt32LE(4 + payload.length, 4);
  header.write("WEBP", 8, "latin1");
  return Buffer.concat([header, payload]);
}

function sanitizeGif(bytes: Buffer, limit: number): Buffer | undefined {
  if (bytes.length < 14) return undefined;
  const header = bytes.subarray(0, 6).toString("latin1");
  if (header !== "GIF87a" && header !== "GIF89a") return undefined;
  const width = bytes.readUInt16LE(6);
  const height = bytes.readUInt16LE(8);
  if (!validDimensions(width, height, limit)) return undefined;

  const packed = bytes[10]!;
  const hasGct = (packed & 0x80) !== 0;
  const gctSize = hasGct ? 3 * (1 << ((packed & 0x07) + 1)) : 0;
  let offset = 13 + gctSize;
  if (offset >= bytes.length) return undefined;

  const kept: Buffer[] = [bytes.subarray(0, offset)];
  const skipSubBlocks = (pos: number): number => {
    let cur = pos;
    while (cur < bytes.length) {
      const size = bytes[cur]!;
      cur++;
      if (size === 0) return cur;
      if (cur + size > bytes.length) return -1;
      cur += size;
    }
    return -1;
  };

  let sawTrailer = false;
  while (offset < bytes.length) {
    const introducer = bytes[offset]!;
    if (introducer === 0x3b) {
      kept.push(Buffer.from([0x3b]));
      sawTrailer = true;
      break;
    }
    if (introducer === 0x2c) {
      // Image descriptor
      if (offset + 10 > bytes.length) return undefined;
      if (!validDimensions(bytes.readUInt16LE(offset + 5), bytes.readUInt16LE(offset + 7), limit)) return undefined;
      const imgPacked = bytes[offset + 9]!;
      const lctSize = (imgPacked & 0x80) !== 0 ? 3 * (1 << ((imgPacked & 0x07) + 1)) : 0;
      const dataStart = offset + 10 + lctSize + 1; // +1 for LZW minimum code size
      if (dataStart > bytes.length) return undefined;
      const next = skipSubBlocks(dataStart);
      if (next < 0) return undefined;
      kept.push(bytes.subarray(offset, next));
      offset = next;
      continue;
    }
    if (introducer === 0x21) {
      // Extension block
      if (offset + 2 > bytes.length) return undefined;
      const label = bytes[offset + 1]!;
      const next = skipSubBlocks(offset + 2);
      if (next < 0) return undefined;
      // Strip Comment Extension (0xFE) blocks.
      if (label !== 0xfe) kept.push(bytes.subarray(offset, next));
      offset = next;
      continue;
    }
    return undefined;
  }
  if (!sawTrailer) return undefined;
  return Buffer.concat(kept);
}

/**
 * Validates raster image bytes (PNG, JPEG, WebP, or GIF only; never SVG), checks dimensions and byte cap,
 * and strips metadata/comment/trailing bytes before storage in `chat-link-previews`.
 */
export function sanitizePreviewImage(
  raw: Buffer,
  contentType?: string,
  maxBytes = LINK_PREVIEW_MAX_IMAGE_BYTES,
  options: { maxDimension?: number; keepPngAnimation?: boolean } = {},
): { bytes: Buffer; extension: PreviewImageExtension; mediaType: string } | undefined {
  if (!raw.length || raw.length > maxBytes) return undefined;
  if (contentType) {
    const mime = contentType.split(";")[0]!.trim().toLowerCase();
    if (mime === "image/svg+xml" || mime.includes("svg") || !ALLOWED_IMAGE_CONTENT_TYPES.has(mime)) {
      return undefined;
    }
  }
  // Reject SVG/XML payloads regardless of Content-Type.
  const headText = raw.subarray(0, Math.min(raw.length, 256)).toString("utf8").trimStart().toLowerCase();
  if (headText.startsWith("<svg") || headText.startsWith("<?xml") || headText.startsWith("<!doctype html") || headText.startsWith("<html")) {
    return undefined;
  }

  const limit = options.maxDimension ?? LINK_PREVIEW_MAX_IMAGE_DIM;
  const png = sanitizePng(raw, limit, options.keepPngAnimation ?? false);
  if (png) return { bytes: png, extension: "png", mediaType: IMAGE_MEDIA_TYPES.png };
  const jpg = sanitizeJpeg(raw, limit);
  if (jpg) return { bytes: jpg, extension: "jpg", mediaType: IMAGE_MEDIA_TYPES.jpg };
  const webp = sanitizeWebp(raw, limit);
  if (webp) return { bytes: webp, extension: "webp", mediaType: IMAGE_MEDIA_TYPES.webp };
  const gif = sanitizeGif(raw, limit);
  if (gif) return { bytes: gif, extension: "gif", mediaType: IMAGE_MEDIA_TYPES.gif };
  return undefined;
}

// ---------------------------------------------------------------------------------------------------------------
// Link preview service.

export interface LinkPreviewServiceDeps {
  repository: ChatRepository;
  settings: ChatSettings;
  configuration?: ConfigurationService;
  blobs?: BlobStorage;
  regionPolicy?: RegionPolicyService;
  transport?: LinkPreviewTransport | (() => LinkPreviewTransport | undefined);
  publicUrl?: string;
  now?: () => number;
  /** Checks membership and returns conversation + whether guests/external members are present. */
  checkConversation?: (context: ExecutionContext, conversationId: string) => Promise<{ conversation: StoredConversation; hasGuests: boolean }>;
}

export interface LinkPreviewService {
  read(context: ExecutionContext, url: string): Promise<{ url: string; text: string; truncated: boolean; title?: string }>;

  preview(context: ExecutionContext, input: { url: string; conversation?: string }): Promise<{ preview: OutsideLinkPreview | null }>;
  validateForMessage(
    context: ExecutionContext,
    conversation: StoredConversation,
    hasGuests: boolean,
    candidate: OutsideLinkPreview | null | undefined,
  ): Promise<OutsideLinkPreview | undefined>;
  cleanupUnreferenced(workspace: string, preview: OutsideLinkPreview | undefined): Promise<void>;
  readImage(workspace: string, key: string): Promise<{ bytes: Buffer; mediaType: string; size: number } | undefined>;
}

function workspacePrefix(workspace: string): string {
  return createHash("sha256").update(workspace).digest("hex").slice(0, 24);
}

function blobKeyOf(workspace: string, publicKey: string): string {
  return `${workspacePrefix(workspace)}-${publicKey}`;
}

function urlHashOf(url: string): string {
  return createHash("sha256").update(url).digest("hex");
}

function localPreviewKeyFromUrl(url: string | undefined): string | undefined {
  if (!url) return undefined;
  const prefix = `${CHAT_LINK_PREVIEW_IMAGES}/`;
  if (!url.startsWith(prefix)) return undefined;
  const key = url.slice(prefix.length);
  return CHAT_LINK_PREVIEW_IMAGE_KEY.test(key) ? key : undefined;
}

export function createLinkPreviewService(deps: LinkPreviewServiceDeps): LinkPreviewService {
  const { repository, settings, blobs, regionPolicy, publicUrl } = deps;
  const resolveTransport = (): LinkPreviewTransport =>
    typeof deps.transport === "function"
      ? (deps.transport.length === 0 ? (deps.transport as () => LinkPreviewTransport | undefined)() ?? fetchPublicHttpsOnce : deps.transport as LinkPreviewTransport)
      : deps.transport ?? fetchPublicHttpsOnce;
  const now = deps.now ?? Date.now;
  /** In-memory fallback only when tests omit BLOB_STORAGE. */
  const memoryBlobs = new Map<string, Buffer>();
  const userAgent = publicUrl ? `OpenWorkspace-LinkPreview (+${publicUrl})` : "OpenWorkspace-LinkPreview";

  async function writeBlob(workspace: string, publicKey: string, bytes: Buffer): Promise<void> {
    const fullKey = blobKeyOf(workspace, publicKey);
    if (blobs) {
      if (await blobs.stat(fullKey)) return;
      const pending = await blobs.begin(fullKey);
      try {
        await pending.write([bytes], { final: true });
        await pending.commit({ size: bytes.length });
      } catch (error) {
        await pending.abort().catch(() => undefined);
        throw error;
      }
    } else {
      memoryBlobs.set(fullKey, Buffer.from(bytes));
    }
  }

  async function hasBlob(workspace: string, publicKey: string): Promise<boolean> {
    const fullKey = blobKeyOf(workspace, publicKey);
    if (blobs) return Boolean(await blobs.stat(fullKey));
    return memoryBlobs.has(fullKey);
  }

  async function removeBlob(workspace: string, publicKey: string): Promise<void> {
    const fullKey = blobKeyOf(workspace, publicKey);
    if (blobs) await blobs.remove(fullKey).catch(() => undefined);
    else memoryBlobs.delete(fullKey);
  }

  async function readImage(workspace: string, key: string): Promise<{ bytes: Buffer; mediaType: string; size: number } | undefined> {
    const match = CHAT_LINK_PREVIEW_IMAGE_KEY.exec(key);
    if (!match) return undefined;
    const ext = match[1] as PreviewImageExtension;
    const mediaType = IMAGE_MEDIA_TYPES[ext];
    const fullKey = blobKeyOf(workspace, key);
    if (blobs) {
      const stat = await blobs.stat(fullKey);
      if (!stat) return undefined;
      const chunks: Buffer[] = [];
      for await (const chunk of await blobs.read(fullKey)) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const bytes = Buffer.concat(chunks);
      return { bytes, mediaType, size: bytes.length };
    }
    const bytes = memoryBlobs.get(fullKey);
    return bytes ? { bytes: Buffer.from(bytes), mediaType, size: bytes.length } : undefined;
  }

  async function checkRegionSend(context: ExecutionContext, hostname: string): Promise<boolean> {
    if (!regionPolicy) return true;
    try {
      const decision = await regionPolicy.decide(context, "send", {
        service: "chat.linkPreviews",
        destination: hostname,
      });
      return decision.allowed;
    } catch {
      return false;
    }
  }

  /** Guarded fetch following at most `LINK_PREVIEW_MAX_REDIRECTS` redirects, rechecking every hop. */
  async function guardedFetch(
    context: ExecutionContext,
    initialUrl: URL,
    options: {
      accept: string;
      maxBytes: number;
      blockedDomains: readonly string[];
      allowedDomains: readonly string[];
    },
  ): Promise<{ finalUrl: URL; response: RawOutsideResponse } | undefined> {
    let current = initialUrl;
    const started = Date.now();
    for (let hop = 0; hop <= LINK_PREVIEW_MAX_REDIRECTS; hop++) {
      const host = hostOf(current);
      if (!domainPermitted(host, options.blockedDomains, options.allowedDomains)) return undefined;
      if (!(await checkRegionSend(context, host))) return undefined;

      const remaining = LINK_PREVIEW_TIMEOUT_MS - (Date.now() - started);
      if (remaining <= 0) return undefined;

      let response: RawOutsideResponse;
      try {
        response = await resolveTransport()({
          url: current.href,
          headers: {
            "user-agent": userAgent,
            accept: options.accept,
            "accept-encoding": "identity",
          },
          timeoutMs: remaining,
          maxBytes: options.maxBytes,
        });
      } catch {
        return undefined;
      }

      if (response.status >= 300 && response.status < 400 && response.headers.location) {
        if (hop === LINK_PREVIEW_MAX_REDIRECTS) return undefined;
        let next: URL;
        try {
          next = new URL(response.headers.location, current);
        } catch {
          return undefined;
        }
        const validated = parseOutsideHttpsUrl(next.href, publicUrl);
        if (!validated) return undefined;
        current = validated;
        continue;
      }

      // 401/403 login-required or any non-200 status returns null cleanly without retry.
      if (response.status !== 200) return undefined;
      return { finalUrl: current, response };
    }
    return undefined;
  }

  /** A deliberate page read uses the preview policy and transport without caching or retrieving any subresources. */
  async function read(context: ExecutionContext, url: string) {
    const policy = await settings.linkPreviews(context.workspace, context.actor.id);
    const parsed = parseOutsideHttpsUrl(url, publicUrl);
    if (!policy.outside || !policy.personal || context.role === "guest" || !parsed) {
      throw new WorkspaceError("forbidden", "This outside page cannot be read.");
    }
    parsed.hash = "";
    const fetched = await guardedFetch(context, parsed, {
      accept: "text/html, text/plain, text/markdown", maxBytes: LINK_PREVIEW_MAX_HTML_BYTES,
      blockedDomains: policy.blockedDomains, allowedDomains: policy.allowedDomains,
    });
    const unavailable = () => new WorkspaceError("unavailable", "No readable public page was returned.");
    if (!fetched || fetched.response.body.length > LINK_PREVIEW_MAX_HTML_BYTES) throw unavailable();
    const mime = fetched.response.headers["content-type"]?.split(";")[0].trim().toLowerCase();
    const raw = fetched.response.body.toString("utf8");
    let title: string | undefined, body: string | undefined;
    if (mime === "text/html") {
      const page = await parseHtmlInWorker(raw, fetched.finalUrl.href, LINK_PREVIEW_WORKER_TIMEOUT_MS, true);
      title = page?.title;
      body = page?.body;
    } else if (mime === "text/plain" || mime === "text/markdown") body = raw.trim();
    if (!body || body.includes("\0")) throw unavailable();
    const text = body.slice(0, 12_000);
    if (scanOutsideContent([title, text].join("\n")).flagged) {
      throw new WorkspaceError("forbidden", "This page contains suspicious instructions.");
    }
    // Never return a redirect destination that might contain a signed token.
    return { url: parsed.href, ...(title && { title }), text, truncated: body.length > text.length };
  }

  async function fetchAndStoreImage(
    context: ExecutionContext,
    imageUrl: string,
    maxBytes: number,
    policy: { blockedDomains: readonly string[]; allowedDomains: readonly string[] },
  ): Promise<string | undefined> {
    const parsed = parseOutsideHttpsUrl(imageUrl, publicUrl);
    if (!parsed) return undefined;
    const fetched = await guardedFetch(context, parsed, {
      accept: "image/png,image/jpeg,image/webp,image/gif",
      maxBytes,
      blockedDomains: policy.blockedDomains,
      allowedDomains: policy.allowedDomains,
    });
    if (!fetched) return undefined;
    const contentType = fetched.response.headers["content-type"];
    const sanitized = sanitizePreviewImage(fetched.response.body, contentType, maxBytes);
    if (!sanitized) return undefined;
    const digest = createHash("sha256").update(sanitized.bytes).digest("hex");
    const key = `${digest}.${sanitized.extension}`;
    await writeBlob(context.workspace, key, sanitized.bytes);
    return key;
  }

  async function preview(
    context: ExecutionContext,
    input: { url: string; conversation?: string },
  ): Promise<{ preview: OutsideLinkPreview | null }> {
    const policy = await settings.linkPreviews(context.workspace, context.actor.id);
    if (!policy.outside || !policy.personal) return { preview: null };

    if (input.conversation && deps.checkConversation) {
      const checked = await deps.checkConversation(context, input.conversation);
      if (checked.conversation.encrypted) return { preview: null };
      if (!policy.withGuests && (checked.hasGuests || checked.conversation.allowsGuests || context.role === "guest")) {
        return { preview: null };
      }
    } else if (!policy.withGuests && context.role === "guest") {
      return { preview: null };
    }

    const parsedUrl = parseOutsideHttpsUrl(input.url, publicUrl);
    if (!parsedUrl) return { preview: null };

    const host = hostOf(parsedUrl);
    if (!domainPermitted(host, policy.blockedDomains, policy.allowedDomains)) return { preview: null };
    if (!(await checkRegionSend(context, host))) return { preview: null };

    const normalizedUrl = parsedUrl.href;
    const hash = urlHashOf(normalizedUrl);
    const ttlMs = Math.max(0, policy.cacheMinutes) * 60_000;

    if (ttlMs > 0) {
      const cached = await repository.linkPreviewCache(context.workspace, hash);
      if (cached && now() - cached.fetchedAt < ttlMs) {
        const imageOk = !cached.imageKey || await hasBlob(context.workspace, cached.imageKey);
        const faviconKey = localPreviewKeyFromUrl(cached.faviconUrl);
        const faviconOk = !faviconKey || await hasBlob(context.workspace, faviconKey);
        if (imageOk && faviconOk) {
          return {
            preview: {
              url: cached.url,
              title: cached.title,
              ...(cached.description ? { description: cached.description } : {}),
              ...(cached.siteName ? { siteName: cached.siteName } : {}),
              ...(cached.faviconUrl ? { faviconUrl: cached.faviconUrl } : {}),
              ...(cached.imageKey ? { imageKey: cached.imageKey } : {}),
            },
          };
        }
      }
    }

    const fetched = await guardedFetch(context, parsedUrl, {
      accept: "text/html",
      maxBytes: LINK_PREVIEW_MAX_HTML_BYTES,
      blockedDomains: policy.blockedDomains,
      allowedDomains: policy.allowedDomains,
    });
    if (!fetched) return { preview: null };

    const contentType = fetched.response.headers["content-type"]?.split(";")[0]?.trim().toLowerCase();
    if (contentType !== "text/html") return { preview: null };

    const html = fetched.response.body.toString("utf8");
    const head = await parseHtmlInWorker(html, fetched.finalUrl.href);
    if (!head?.title) return { preview: null };

    const imageKey = head.imageUrl
      ? await fetchAndStoreImage(context, head.imageUrl, LINK_PREVIEW_MAX_IMAGE_BYTES, policy)
      : undefined;
    const faviconKey = head.faviconUrl
      ? await fetchAndStoreImage(context, head.faviconUrl, LINK_PREVIEW_MAX_FAVICON_BYTES, policy)
      : undefined;
    const faviconUrl = faviconKey ? chatLinkPreviewImageUrl(faviconKey) : undefined;

    const result: OutsideLinkPreview = {
      url: normalizedUrl,
      title: head.title,
      ...(head.description ? { description: head.description } : {}),
      ...(head.siteName ? { siteName: head.siteName } : {}),
      ...(faviconUrl ? { faviconUrl } : {}),
      ...(imageKey ? { imageKey } : {}),
    };

    if (ttlMs > 0) {
      await repository.putLinkPreviewCache({
        workspace: context.workspace,
        urlHash: hash,
        url: result.url,
        title: result.title,
        ...(result.description ? { description: result.description } : {}),
        ...(result.siteName ? { siteName: result.siteName } : {}),
        ...(result.faviconUrl ? { faviconUrl: result.faviconUrl } : {}),
        ...(result.imageKey ? { imageKey: result.imageKey } : {}),
        fetchedAt: now(),
      });
    }

    return { preview: result };
  }

  async function validateForMessage(
    context: ExecutionContext,
    conversation: StoredConversation,
    hasGuests: boolean,
    candidate: OutsideLinkPreview | null | undefined,
  ): Promise<OutsideLinkPreview | undefined> {
    if (!candidate || conversation.encrypted) return undefined;
    const policy = await settings.linkPreviews(context.workspace, context.actor.id);
    if (!policy.outside || !policy.personal) return undefined;
    if (!policy.withGuests && (hasGuests || conversation.allowsGuests || context.role === "guest")) {
      return undefined;
    }

    const parsed = parseOutsideHttpsUrl(candidate.url, publicUrl);
    if (!parsed) return undefined;
    const host = hostOf(parsed);
    if (!domainPermitted(host, policy.blockedDomains, policy.allowedDomains)) return undefined;
    if (!(await checkRegionSend(context, host))) return undefined;

    const title = candidate.title?.trim().slice(0, 300);
    if (!title) return undefined;
    const description = candidate.description?.trim().slice(0, 600) || undefined;
    const siteName = candidate.siteName?.trim().slice(0, 120) || undefined;

    let imageKey: string | undefined;
    if (candidate.imageKey && CHAT_LINK_PREVIEW_IMAGE_KEY.test(candidate.imageKey) && await hasBlob(context.workspace, candidate.imageKey)) {
      imageKey = candidate.imageKey;
    }
    let faviconUrl: string | undefined;
    const faviconKey = localPreviewKeyFromUrl(candidate.faviconUrl);
    if (faviconKey && await hasBlob(context.workspace, faviconKey)) {
      faviconUrl = chatLinkPreviewImageUrl(faviconKey);
    }

    return {
      url: parsed.href,
      title,
      ...(description ? { description } : {}),
      ...(siteName ? { siteName } : {}),
      ...(faviconUrl ? { faviconUrl } : {}),
      ...(imageKey ? { imageKey } : {}),
    };
  }

  async function cleanupUnreferenced(workspace: string, previewToClean: OutsideLinkPreview | undefined): Promise<void> {
    if (!previewToClean) return;
    const keys = new Set<string>();
    if (previewToClean.imageKey && CHAT_LINK_PREVIEW_IMAGE_KEY.test(previewToClean.imageKey)) {
      keys.add(previewToClean.imageKey);
    }
    const faviconKey = localPreviewKeyFromUrl(previewToClean.faviconUrl);
    if (faviconKey) keys.add(faviconKey);

    for (const key of keys) {
      const refs = await repository.linkPreviewImageReferences(workspace, key);
      if (refs === 0) {
        await repository.deleteLinkPreviewCacheByImage(workspace, key);
        await removeBlob(workspace, key);
      }
    }
  }

  return { read, preview, validateForMessage, cleanupUnreferenced, readImage };
}

/** Registers the authenticated workspace route serving sanitized outside link preview images (CHAT-131). */
export function registerLinkPreviewRoute(
  context: Pick<ServerContext, "app" | "allow">,
  service: Pick<LinkPreviewService, "readImage">,
): void {
  context.app.get<{ Params: { key: string } }>(`${CHAT_LINK_PREVIEW_IMAGES}/:key`, {
    preHandler: context.allow("read"),
    schema: {
      summary: "A sanitized outside link preview image kept by Chat for this organization",
      tags: ["chat"],
      params: {
        type: "object",
        required: ["key"],
        properties: { key: { type: "string", pattern: CHAT_LINK_PREVIEW_IMAGE_KEY.source } },
      },
    },
  }, async (request, reply) => {
    const workspace = request.principal?.workspace?.id;
    const key = request.params.key;
    if (!workspace || !CHAT_LINK_PREVIEW_IMAGE_KEY.test(key)) {
      return reply.code(404).send({ code: "not_found", message: "No such link preview image." });
    }
    const image = await service.readImage(workspace, key);
    if (!image) {
      return reply.code(404).send({ code: "not_found", message: "No such link preview image." });
    }
    return reply
      .type(image.mediaType)
      .header("Content-Length", image.size)
      .header("Cache-Control", "private, max-age=3600")
      .header("X-Content-Type-Options", "nosniff")
      .header("Content-Security-Policy", "default-src 'none'; sandbox")
      .header("Cross-Origin-Resource-Policy", "same-origin")
      .header("Content-Disposition", "inline")
      .send(image.bytes);
  });
}

/** Validates that a caller provided a well-formed URL argument before running preview logic. */
export function requirePreviewUrl(raw: unknown): string {
  if (typeof raw !== "string" || !raw.trim() || raw.trim().length > 2048) {
    throw new WorkspaceError("invalid_input", "Provide a URL to preview.");
  }
  return raw.trim();
}
