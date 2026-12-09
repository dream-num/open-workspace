import type { EventDefinition } from "./event.ts";

/*
 * Product Feedback Contracts & Privacy Sanitization (BP82; RD.3, RDY-BP-003, RDY-BP-AT-02):
 *
 * Pure types, runtime validation, screenshot magic-byte checks, and metadata PII scrubbing shared
 * between client and server. Never includes user ID, email, display name, org member list, cookies,
 * or session headers unless the caller explicitly opts in via `includeReporter: true`.
 */

export const PRODUCT_FEEDBACK_RESOURCE = "admin.feedback";

export const PRODUCT_FEEDBACK_CATEGORIES = ["bug", "suggestion", "usability", "other"] as const;
export type ProductFeedbackCategory = (typeof PRODUCT_FEEDBACK_CATEGORIES)[number];

export const PRODUCT_FEEDBACK_MIMES = ["image/png", "image/jpeg", "image/webp"] as const;
export type ProductFeedbackScreenshotMime = (typeof PRODUCT_FEEDBACK_MIMES)[number];

/** Maximum decoded screenshot size allowed (2 MiB). */
export const PRODUCT_FEEDBACK_MAX_SCREENSHOT_BYTES = 2 * 1024 * 1024;
export const PRODUCT_FEEDBACK_SUMMARY_MAX = 200;
export const PRODUCT_FEEDBACK_DESCRIPTION_MAX = 8_000;
export const PRODUCT_FEEDBACK_PAGE_PATH_MAX = 200;

export const PRODUCT_FEEDBACK_CAPABILITIES = {
  submit: "admin.feedback.submit",
  list: "admin.feedback.list",
  get: "admin.feedback.get",
} as const;

export interface ProductFeedbackClientInfo {
  viewport?: string;
  locale?: string;
  theme?: string;
}

export interface ProductFeedbackSubmitInput {
  category: ProductFeedbackCategory;
  summary: string;
  description: string;
  pagePath: string;
  screenshotDataUrl?: string;
  screenshotEdited?: boolean;
  includeReporter?: boolean;
  clientInfo?: ProductFeedbackClientInfo;
}

export interface ProductFeedbackIssue {
  id: string;
  workspaceId: string;
  category: ProductFeedbackCategory;
  labels: string[];
  summary: string;
  description: string;
  pagePath: string;
  hasScreenshot: boolean;
  screenshotDataUrl?: string;
  screenshotMime?: ProductFeedbackScreenshotMime;
  screenshotEdited: boolean;
  reporterIncluded: boolean;
  reporterUserId: string | null;
  reporterName?: string | null;
  clientInfo?: ProductFeedbackClientInfo;
  externalIssueUrl?: string | null;
  createdAt: number;
}

export const productFeedbackSubmittedEvent: EventDefinition = {
  type: "admin.feedback.submitted",
  version: 1,
  resource: PRODUCT_FEEDBACK_RESOURCE,
  description: "A workspace member submitted product feedback. Carries zero personal data.",
  data: {
    type: "object",
    required: ["id", "category", "labels", "pagePath", "hasScreenshot", "screenshotEdited", "reporterIncluded"],
    additionalProperties: false,
    properties: {
      id: { type: "string", description: "Created feedback issue identifier." },
      category: { type: "string", enum: [...PRODUCT_FEEDBACK_CATEGORIES], description: "Feedback category." },
      labels: { type: "array", items: { type: "string" }, description: "Applied labels (always includes 'feedback')." },
      pagePath: { type: "string", description: "Sanitized route path where feedback was opened." },
      hasScreenshot: { type: "boolean", description: "Whether an attached screenshot was included." },
      screenshotEdited: { type: "boolean", description: "Whether the user annotated or redacted the screenshot." },
      reporterIncluded: { type: "boolean", description: "Whether the reporter explicitly opted in to attach their identity." },
    },
  },
};

export function isProductFeedbackCategory(value: unknown): value is ProductFeedbackCategory {
  return typeof value === "string" && (PRODUCT_FEEDBACK_CATEGORIES as readonly string[]).includes(value);
}

/** Always attaches the canonical `"feedback"` label plus the category label. */
export function labelsForFeedbackCategory(category: ProductFeedbackCategory): string[] {
  return ["feedback", category];
}

const BEARER_PATTERN = /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}\b/gi;
const JWT_PATTERN = /\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\b/g;
const EMAIL_PATTERN = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const TOKEN_PARAM_PATTERN = /\b(?:token|access_token|id_token|code|secret|password|key|email)=[^&#\s]+/gi;

/** Scrubs accidental Bearer tokens, JWTs, emails, and secret query pairs from metadata strings. */
export function scrubFeedbackMetadataText(raw: string, maxLength = 200): string {
  return raw
    .replace(BEARER_PATTERN, "Bearer [redacted]")
    .replace(JWT_PATTERN, "[redacted-jwt]")
    .replace(EMAIL_PATTERN, "[redacted-email]")
    .replace(TOKEN_PARAM_PATTERN, "[redacted]")
    .replace(/[\u0000-\u001F\u007F]/g, "")
    .trim()
    .slice(0, maxLength);
}

/**
 * Sanitizes a browser route/hash into a clean, parameter-free path (e.g. `#/decisions` or `#/drive`).
 * Strips query strings, credentials, tokens, and email addresses so unintended personal data never leaks.
 */
export function sanitizeFeedbackPagePath(raw: string): string {
  const input = typeof raw === "string" ? raw.trim() : "";
  if (!input) return "#/";
  let candidate = input;
  // If a full URL was passed, extract only its hash or pathname (dropping origin, auth, and search).
  if (/^https?:\/\//i.test(candidate)) {
    try {
      const parsed = new URL(candidate);
      candidate = parsed.hash || parsed.pathname || "#/";
    } catch {
      candidate = "#/";
    }
  }
  // Drop query strings anywhere in hash or path.
  const qIndex = candidate.indexOf("?");
  if (qIndex >= 0) candidate = candidate.slice(0, qIndex);
  // Drop secondary fragment if present after `#/...#...`.
  if (candidate.startsWith("#")) {
    const secondHash = candidate.indexOf("#", 1);
    if (secondHash >= 0) candidate = candidate.slice(0, secondHash);
  } else {
    const hashIdx = candidate.indexOf("#");
    if (hashIdx >= 0) candidate = candidate.slice(hashIdx);
    const secondHash = candidate.indexOf("#", 1);
    if (secondHash >= 0) candidate = candidate.slice(0, secondHash);
  }
  const scrubbed = scrubFeedbackMetadataText(candidate, PRODUCT_FEEDBACK_PAGE_PATH_MAX);
  if (!scrubbed || scrubbed === "#") return "#/";
  let normalized: string;
  if (scrubbed.startsWith("#/")) normalized = scrubbed;
  else if (scrubbed.startsWith("#")) normalized = `#/${scrubbed.slice(1).replace(/^\/+/, "")}`;
  else if (scrubbed.startsWith("/")) normalized = `#${scrubbed}`;
  else normalized = `#/${scrubbed}`;
  return normalized.slice(0, PRODUCT_FEEDBACK_PAGE_PATH_MAX);
}

/** Keeps only whitelisted, scrubbed client display metadata (`viewport`, `locale`, `theme`). */
export function sanitizeFeedbackClientInfo(raw: unknown): ProductFeedbackClientInfo | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const source = raw as Record<string, unknown>;
  const out: ProductFeedbackClientInfo = {};
  if (typeof source.viewport === "string") {
    const cleaned = scrubFeedbackMetadataText(source.viewport, 40);
    if (cleaned) out.viewport = cleaned;
  }
  if (typeof source.locale === "string") {
    const cleaned = scrubFeedbackMetadataText(source.locale, 32);
    if (cleaned) out.locale = cleaned;
  }
  if (typeof source.theme === "string") {
    const cleaned = scrubFeedbackMetadataText(source.theme, 24);
    if (cleaned) out.theme = cleaned;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

const DATA_URL_REGEX = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/=\s]+)$/i;
const CANONICAL_BASE64_REGEX = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

function encodeBase64Bytes(bytes: Uint8Array): string {
  if (typeof Buffer !== "undefined") {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
  }
  if (typeof btoa === "function") {
    let binary = "";
    const chunkSize = 0x8000;
    for (let i = 0; i < bytes.length; i += chunkSize) {
      binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
    }
    return btoa(binary);
  }
  return "";
}

function decodeCanonicalBase64Bytes(base64: string): Uint8Array | undefined {
  const compact = base64.replace(/\s+/g, "");
  if (!compact || compact.length % 4 !== 0 || !CANONICAL_BASE64_REGEX.test(compact)) {
    return undefined;
  }
  let bytes: Uint8Array | undefined;
  if (typeof Buffer !== "undefined") {
    const buf = Buffer.from(compact, "base64");
    bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  } else if (typeof atob === "function") {
    try {
      const binary = atob(compact);
      bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    } catch {
      return undefined;
    }
  }
  if (!bytes || bytes.length === 0) return undefined;
  // Verify canonical round-trip equality so non-zero padding bits or trailing garbage are rejected.
  if (encodeBase64Bytes(bytes) !== compact) return undefined;
  return bytes;
}

function matchesMagicBytes(mime: ProductFeedbackScreenshotMime, bytes: Uint8Array): boolean {
  if (mime === "image/png") {
    return (
      bytes.length >= 8
      && bytes[0] === 0x89
      && bytes[1] === 0x50
      && bytes[2] === 0x4e
      && bytes[3] === 0x47
      && bytes[4] === 0x0d
      && bytes[5] === 0x0a
      && bytes[6] === 0x1a
      && bytes[7] === 0x0a
    );
  }
  if (mime === "image/jpeg") {
    return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  }
  // image/webp: RIFF....WEBP
  return (
    bytes.length >= 12
    && bytes[0] === 0x52
    && bytes[1] === 0x49
    && bytes[2] === 0x46
    && bytes[3] === 0x46
    && bytes[8] === 0x57
    && bytes[9] === 0x45
    && bytes[10] === 0x42
    && bytes[11] === 0x50
  );
}

export type ScreenshotValidationResult =
  | { ok: true; mime: ProductFeedbackScreenshotMime; byteLength: number; normalizedDataUrl: string }
  | { ok: false; reason: string };

/**
 * Strictly validates a feedback screenshot data URL:
 * - Only `data:image/(png|jpeg|webp);base64,...` is permitted (rejects SVG, HTML, javascript:, etc.).
 * - Decoded payload must be `> 0` and `<= 2 MiB`.
 * - Decoded bytes must match the declared PNG, JPEG, or RIFF..WEBP magic header.
 */
export function validateFeedbackScreenshotDataUrl(dataUrl: string): ScreenshotValidationResult {
  if (typeof dataUrl !== "string") {
    return { ok: false, reason: "Screenshot must be a base64-encoded PNG, JPEG, or WebP data URL." };
  }
  const trimmed = dataUrl.trim();
  // Quick upper-bound check before base64 decoding to avoid allocating huge buffers.
  const maxEncodedChars = Math.ceil((PRODUCT_FEEDBACK_MAX_SCREENSHOT_BYTES * 4) / 3) + 128;
  if (trimmed.length > maxEncodedChars) {
    return { ok: false, reason: "Screenshot exceeds the 2 MB size limit." };
  }
  const match = DATA_URL_REGEX.exec(trimmed);
  if (!match) {
    return { ok: false, reason: "Screenshot must be a valid data:image/png, data:image/jpeg, or data:image/webp base64 data URL." };
  }
  const subtype = match[1]!.toLowerCase() as "png" | "jpeg" | "webp";
  const mime = `image/${subtype}` as ProductFeedbackScreenshotMime;
  const compactBase64 = match[2]!.replace(/\s+/g, "");
  const bytes = decodeCanonicalBase64Bytes(compactBase64);
  if (!bytes || bytes.length === 0) {
    return { ok: false, reason: "Screenshot base64 payload is empty or non-canonical." };
  }
  if (bytes.length > PRODUCT_FEEDBACK_MAX_SCREENSHOT_BYTES) {
    return { ok: false, reason: "Screenshot exceeds the 2 MB size limit." };
  }
  if (!matchesMagicBytes(mime, bytes)) {
    return { ok: false, reason: `Screenshot content does not match the declared ${mime} magic bytes.` };
  }
  return {
    ok: true,
    mime,
    byteLength: bytes.length,
    normalizedDataUrl: `data:${mime};base64,${compactBase64}`,
  };
}
