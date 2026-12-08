import {
  normalizeAnchorQuote,
  QUOTE_CONTEXT_MAX_CHARS,
  type PassageAnchor,
  type PassageAnchorQuote,
} from "@open-workspace/core/knowledge";

/*
 * Mail paragraph anchors (BP87; Z.17 E.8, E.9): bounded, linear-time plain-text and HTML-part paragraph
 * splitting, UTF-16 offset tracking, normalized <=32-code-point quote extraction, and bounded deep-link URL
 * serialization shared between Mail's server producer/resolver and Web Mail's client navigation.
 */

export const MAIL_MESSAGE_RESOURCE = "mail.message";
export const MAIL_PLAIN_MIME_PART = "text/plain";
export const MAIL_HTML_MIME_PART = "text/html";

/** Maximum UTF-16 characters scanned per MIME part to prevent indexing blowup and pathological inputs. */
export const MAX_MAIL_PART_CHARS = 200_000;
export const MAX_MAIL_ANCHOR_BODY_CHARS = MAX_MAIL_PART_CHARS;
/** Maximum paragraph passages emitted per MIME part. */
export const MAX_PARAGRAPHS_PER_PART = 200;
export const MAX_MAIL_ANCHOR_PARAGRAPHS = MAX_PARAGRAPHS_PER_PART;
/** Maximum Unicode code points of `quote.exact` serialized into a hash URL fragment. */
export const MAX_URL_QUOTE_EXACT_CHARS = 240;
/** Local UTF-16 code-unit window sliced around a paragraph before `normalizeAnchorQuote` (O(1) per paragraph). */
const QUOTE_CONTEXT_WINDOW_UNITS = QUOTE_CONTEXT_MAX_CHARS * 2 + 2;

function sliceQuoteContextWindow(
  text: string,
  startOffset: number,
  endOffset: number,
): { prefix?: string; suffix?: string } {
  let prefix: string | undefined;
  if (startOffset > 0) {
    let pStart = Math.max(0, startOffset - QUOTE_CONTEXT_WINDOW_UNITS);
    if (pStart > 0 && pStart < startOffset) {
      const lead = text.charCodeAt(pStart);
      if (lead >= 0xdc00 && lead <= 0xdfff) pStart++;
    }
    if (pStart < startOffset) prefix = text.slice(pStart, startOffset);
  }
  let suffix: string | undefined;
  if (endOffset < text.length) {
    let sEnd = Math.min(text.length, endOffset + QUOTE_CONTEXT_WINDOW_UNITS);
    if (sEnd > endOffset && sEnd < text.length) {
      const trail = text.charCodeAt(sEnd - 1);
      if (trail >= 0xd800 && trail <= 0xdbff) sEnd--;
    }
    if (sEnd > endOffset) suffix = text.slice(endOffset, sEnd);
  }
  return { prefix, suffix };
}

export type MailPartAnchor = Extract<PassageAnchor, { kind: "mailPart" }>;

export interface MailBodyParagraph {
  /** Canonical MIME part identifier (`"text/plain"` or `"text/html"`). */
  mimePart: string;
  /** 0-based paragraph index within this MIME part. */
  index: number;
  /** Exact UTF-16 start offset of `text` within the canonical normalized part body. */
  startOffset: number;
  /** Exact UTF-16 exclusive end offset (`startOffset + text.length`). */
  endOffset: number;
  /** Verbatim trimmed paragraph text matching `partText.slice(startOffset, endOffset)`. */
  text: string;
  /** Normalized quote carrying `exact` and at most 32 code points of `prefix` / `suffix`. */
  quote: PassageAnchorQuote;
}

export interface ParsedMailPartQuery {
  anchor?: MailPartAnchor;
  revision?: string;
  passageId?: string;
}

const RAW_DROPPED_TAGS = new Set(["script", "style", "head", "title"]);
const BLOCK_END_TAGS = new Set(["p", "div", "li", "tr", "h1", "h2", "h3", "h4", "h5", "h6", "blockquote", "table"]);
const HTML_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: "\"",
  apos: "'",
  nbsp: " ",
};

/** Bounds a MIME part body to `MAX_MAIL_PART_CHARS` UTF-16 code units without splitting a surrogate pair. */
export function boundMailPartText(text: string): string {
  if (text.length <= MAX_MAIL_PART_CHARS) return text;
  let end = MAX_MAIL_PART_CHARS;
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end--;
  return text.slice(0, end);
}

export function normalizeMailBodyText(text: string): string {
  return boundMailPartText(text).replace(/\r\n?/g, "\n");
}

function isAsciiLetter(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isTagNameChar(code: number): boolean {
  return isAsciiLetter(code) || (code >= 48 && code <= 57) || code === 45 || code === 58;
}

function decodeHtmlEntitiesLinear(input: string): string {
  if (!input.includes("&")) return input;
  return input.replace(/&(#x[0-9a-f]{1,6}|#[0-9]{1,7}|[a-z]{1,12});/gi, (whole, name: string) => {
    if (name[0] === "#") {
      const code = name[1].toLowerCase() === "x"
        ? Number.parseInt(name.slice(2), 16)
        : Number.parseInt(name.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    return HTML_ENTITIES[name.toLowerCase()] ?? whole;
  });
}

function collapseHtmlWhitespaceLinear(input: string): string {
  const out: string[] = [];
  let pendingSpaces = "";
  let consecutiveNewlines = 0;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (ch === "\r") continue;
    if (ch === " " || ch === "\t") {
      pendingSpaces += ch;
      continue;
    }
    if (ch === "\n") {
      // Drop trailing spaces/tabs immediately preceding a newline and cap runs at two newlines.
      pendingSpaces = "";
      if (consecutiveNewlines < 2) {
        out.push("\n");
        consecutiveNewlines++;
      }
      continue;
    }
    if (pendingSpaces) {
      out.push(pendingSpaces);
      pendingSpaces = "";
    }
    consecutiveNewlines = 0;
    out.push(ch);
  }
  return out.join("").trim();
}

/**
 * Bounded, strictly O(N) HTML-to-text extractor safe against ReDoS and pathological inputs
 * (unclosed `<style>`/`<script>`/`<!--`, or large runs of `<`).
 */
export function extractSafeHtmlText(html: string): string {
  const src = boundMailPartText(html);
  const len = src.length;
  if (len === 0) return "";
  const out: string[] = [];
  let lowerSrc: string | undefined;
  let i = 0;

  while (i < len) {
    const lt = src.indexOf("<", i);
    if (lt === -1) {
      out.push(src.slice(i));
      break;
    }
    if (lt > i) {
      out.push(src.slice(i, lt));
    }
    if (lt + 1 >= len) {
      out.push("<");
      break;
    }
    // HTML comment: linear scan for closing `-->`; unclosed comments drop the remainder safely.
    if (src.startsWith("<!--", lt)) {
      const endComment = src.indexOf("-->", lt + 4);
      if (endComment === -1) break;
      i = endComment + 3;
      continue;
    }

    const nextCode = src.charCodeAt(lt + 1);
    const startsTag = isAsciiLetter(nextCode) || nextCode === 47 /* / */ || nextCode === 33 /* ! */ || nextCode === 63 /* ? */;
    if (!startsTag) {
      out.push("<");
      i = lt + 1;
      continue;
    }

    // Linear forward scan to tag end `>` (respecting quoted attribute values); aborts cleanly if `<` appears unquoted.
    let p = lt + 1;
    let quoteChar = 0;
    let gt = -1;
    let abortedAt = -1;
    while (p < len) {
      const code = src.charCodeAt(p);
      if (quoteChar !== 0) {
        if (code === quoteChar) quoteChar = 0;
      } else if (code === 34 /* " */ || code === 39 /* ' */) {
        quoteChar = code;
      } else if (code === 62 /* > */) {
        gt = p;
        break;
      } else if (code === 60 /* < */) {
        abortedAt = p;
        break;
      }
      p++;
    }

    if (abortedAt !== -1) {
      out.push(src.slice(lt, abortedAt));
      i = abortedAt;
      continue;
    }
    if (gt === -1) {
      // Unclosed tag reaching EOF: drop cleanly in O(1) without backtracking.
      break;
    }

    let nameStart = lt + 1;
    let closing = false;
    if (src.charCodeAt(nameStart) === 47 /* / */) {
      closing = true;
      nameStart++;
    }
    let nameEnd = nameStart;
    while (nameEnd < gt && isTagNameChar(src.charCodeAt(nameEnd))) nameEnd++;
    const tagName = src.slice(nameStart, nameEnd).toLowerCase();

    if (!closing && RAW_DROPPED_TAGS.has(tagName)) {
      let selfClosePos = gt - 1;
      while (selfClosePos > nameEnd && (src[selfClosePos] === " " || src[selfClosePos] === "\t")) selfClosePos--;
      if (src[selfClosePos] === "/") {
        i = gt + 1;
        continue;
      }
      lowerSrc ??= src.toLowerCase();
      const closeMarker = `</${tagName}`;
      let searchFrom = gt + 1;
      let closeGt = -1;
      while (searchFrom < len) {
        const found = lowerSrc.indexOf(closeMarker, searchFrom);
        if (found === -1) break;
        let afterName = found + closeMarker.length;
        while (afterName < len && (src[afterName] === " " || src[afterName] === "\t" || src[afterName] === "\r" || src[afterName] === "\n")) {
          afterName++;
        }
        if (afterName < len && src[afterName] === ">") {
          closeGt = afterName;
          break;
        }
        searchFrom = found + closeMarker.length;
      }
      if (closeGt === -1) {
        // Unclosed `<style>`/`<script>`/`<head>`/`<title>`: drop to EOF in linear time.
        break;
      }
      i = closeGt + 1;
      continue;
    }

    if (tagName === "br" || (closing && BLOCK_END_TAGS.has(tagName))) {
      out.push("\n");
    }
    i = gt + 1;
  }

  return collapseHtmlWhitespaceLinear(decodeHtmlEntitiesLinear(out.join("")));
}

export function isHtmlMimePart(mimePart: string): boolean {
  const lower = mimePart.trim().toLowerCase();
  return lower === MAIL_HTML_MIME_PART || lower === "html";
}

export function isPlainMimePart(mimePart: string): boolean {
  const lower = mimePart.trim().toLowerCase();
  return lower === MAIL_PLAIN_MIME_PART || lower === "plain" || lower === "text";
}

/**
 * Returns the canonical normalized text body for a MIME part of a mail message.
 * Supports `"text/plain"`, `"text/html"`, and generic RFC part paths (such as `"1"` or `"1.1"`).
 */
export function canonicalMailPartText(
  message: { text?: string; html?: string },
  mimePart: string,
): { mimePart: string; text: string } | undefined {
  const plain = normalizeMailBodyText(message.text ?? "");
  const html = message.html ? normalizeMailBodyText(extractSafeHtmlText(message.html)) : "";
  if (isHtmlMimePart(mimePart)) {
    return html.trim().length > 0 ? { mimePart: MAIL_HTML_MIME_PART, text: html } : undefined;
  }
  if (isPlainMimePart(mimePart)) {
    return plain.trim().length > 0 ? { mimePart: MAIL_PLAIN_MIME_PART, text: plain } : undefined;
  }
  if (plain.trim().length > 0) {
    return { mimePart: MAIL_PLAIN_MIME_PART, text: plain };
  }
  if (html.trim().length > 0) {
    return { mimePart: MAIL_HTML_MIME_PART, text: html };
  }
  return undefined;
}

function hasBlankLineSeparator(text: string): boolean {
  const len = text.length;
  let i = 0;
  while (i < len) {
    const nl = text.indexOf("\n", i);
    if (nl === -1) return false;
    let p = nl + 1;
    while (p < len && (text[p] === " " || text[p] === "\t")) p++;
    if (p < len && text[p] === "\n") return true;
    i = p;
  }
  return false;
}

function isWhitespaceChar(ch: string): boolean {
  return ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f" || ch === "\v" || ch === "\u00a0";
}

/**
 * Splits a normalized mail body part into trimmed paragraphs with exact UTF-16 `startOffset` / `endOffset`
 * positions and normalized `PassageAnchorQuote` values (`prefix` / `suffix` bounded to 32 code points).
 * Strictly bounded by `MAX_MAIL_PART_CHARS` and `MAX_PARAGRAPHS_PER_PART` in O(N) linear time.
 */
export function splitMailParagraphs(
  body: string,
  mimePart: string,
  mode: "blank-lines-or-lines" | "lines" = isHtmlMimePart(mimePart) ? "lines" : "blank-lines-or-lines",
): MailBodyParagraph[] {
  const normalized = normalizeMailBodyText(body);
  if (!normalized.trim()) return [];
  const splitOnBlankLines = mode !== "lines" && hasBlankLineSeparator(normalized);
  const paragraphs: MailBodyParagraph[] = [];
  const len = normalized.length;
  let cursor = 0;
  let index = 0;

  const pushSlice = (rawStart: number, rawEnd: number) => {
    if (paragraphs.length >= MAX_PARAGRAPHS_PER_PART) return;
    let startOffset = rawStart;
    let endOffset = rawEnd;
    while (startOffset < endOffset && isWhitespaceChar(normalized[startOffset])) startOffset++;
    while (endOffset > startOffset && isWhitespaceChar(normalized[endOffset - 1])) endOffset--;
    if (endOffset <= startOffset) return;
    const text = normalized.slice(startOffset, endOffset);
    const { prefix, suffix } = sliceQuoteContextWindow(normalized, startOffset, endOffset);
    const quote = normalizeAnchorQuote({ exact: text, prefix, suffix });
    if (!quote) return;
    paragraphs.push({ mimePart, index: index++, startOffset, endOffset, text, quote });
  };

  if (splitOnBlankLines) {
    let i = 0;
    while (i < len && paragraphs.length < MAX_PARAGRAPHS_PER_PART) {
      const nl = normalized.indexOf("\n", i);
      if (nl === -1) break;
      let p = nl + 1;
      while (p < len && (normalized[p] === " " || normalized[p] === "\t")) p++;
      if (p < len && normalized[p] === "\n") {
        let sepEnd = p + 1;
        while (sepEnd < len) {
          if (normalized[sepEnd] === "\n") {
            sepEnd++;
            continue;
          }
          if (normalized[sepEnd] === " " || normalized[sepEnd] === "\t") {
            let look = sepEnd;
            while (look < len && (normalized[look] === " " || normalized[look] === "\t")) look++;
            if (look < len && normalized[look] === "\n") {
              sepEnd = look + 1;
              continue;
            }
          }
          break;
        }
        pushSlice(cursor, nl);
        cursor = sepEnd;
        i = sepEnd;
      } else {
        i = p;
      }
    }
    if (paragraphs.length < MAX_PARAGRAPHS_PER_PART) {
      pushSlice(cursor, len);
    }
  } else {
    let i = 0;
    while (i < len && paragraphs.length < MAX_PARAGRAPHS_PER_PART) {
      const nl = normalized.indexOf("\n", i);
      if (nl === -1) break;
      pushSlice(cursor, nl);
      let sepEnd = nl + 1;
      while (sepEnd < len && normalized[sepEnd] === "\n") sepEnd++;
      cursor = sepEnd;
      i = sepEnd;
    }
    if (paragraphs.length < MAX_PARAGRAPHS_PER_PART) {
      pushSlice(cursor, len);
    }
  }

  return paragraphs;
}

/**
 * Extracts canonical MIME part bodies and paragraph passages from a mail message.
 * When both HTML and plain text exist, HTML paragraphs are indexed under `"text/html"`, and any distinct
 * plain-text paragraphs not already present in the HTML body are indexed under `"text/plain"`.
 */
export function extractMailMessageParagraphs(
  message: { text?: string; html?: string },
): { parts: Map<string, string>; paragraphs: MailBodyParagraph[] } {
  const plainBody = normalizeMailBodyText(message.text ?? "");
  const htmlBody = message.html ? normalizeMailBodyText(extractSafeHtmlText(message.html)) : "";
  const parts = new Map<string, string>();
  const paragraphs: MailBodyParagraph[] = [];

  if (htmlBody.trim().length > 0) {
    parts.set(MAIL_HTML_MIME_PART, htmlBody);
    const htmlParagraphs = splitMailParagraphs(htmlBody, MAIL_HTML_MIME_PART, "lines");
    paragraphs.push(...htmlParagraphs);
    if (plainBody.trim().length > 0) {
      parts.set(MAIL_PLAIN_MIME_PART, plainBody);
      const htmlTexts = new Set(htmlParagraphs.map((entry) => entry.text));
      let addedPlain = 0;
      for (const entry of splitMailParagraphs(plainBody, MAIL_PLAIN_MIME_PART, "blank-lines-or-lines")) {
        if (addedPlain >= MAX_PARAGRAPHS_PER_PART) break;
        if (!htmlTexts.has(entry.text)) {
          paragraphs.push(entry);
          addedPlain++;
        }
      }
    }
  } else if (plainBody.trim().length > 0) {
    parts.set(MAIL_PLAIN_MIME_PART, plainBody);
    paragraphs.push(...splitMailParagraphs(plainBody, MAIL_PLAIN_MIME_PART, "blank-lines-or-lines"));
  }

  return { parts, paragraphs };
}

/** Builds a validated `mailPart` anchor with normalized `exact`/`prefix`/`suffix` quote from its canonical part text. */
export function buildMailPartAnchor(params: {
  mailboxId: string;
  messageId: string;
  mimePart: string;
  partText: string;
  startOffset: number;
  text: string;
}): MailPartAnchor {
  const { prefix, suffix } = sliceQuoteContextWindow(
    params.partText,
    params.startOffset,
    params.startOffset + params.text.length,
  );
  const quote = normalizeAnchorQuote({ exact: params.text, prefix, suffix });
  return {
    kind: "mailPart",
    mailboxId: params.mailboxId,
    messageId: params.messageId,
    mimePart: params.mimePart,
    startOffset: params.startOffset,
    ...(quote ? { quote } : {}),
  };
}

function capUrlQuote(quote: PassageAnchorQuote | undefined): PassageAnchorQuote | undefined {
  const normalized = normalizeAnchorQuote(quote);
  if (!normalized) return undefined;
  const chars = [...normalized.exact];
  if (chars.length <= MAX_URL_QUOTE_EXACT_CHARS) return normalized;
  const exact = chars.slice(0, MAX_URL_QUOTE_EXACT_CHARS).join("");
  const trailing = chars.slice(MAX_URL_QUOTE_EXACT_CHARS, MAX_URL_QUOTE_EXACT_CHARS + QUOTE_CONTEXT_MAX_CHARS).join("");
  return normalizeAnchorQuote({
    exact,
    ...(normalized.prefix ? { prefix: normalized.prefix } : {}),
    ...(trailing ? { suffix: trailing } : normalized.suffix ? { suffix: normalized.suffix } : {}),
  });
}

/**
 * Builds the canonical Web Mail hash URL that navigates straight to a `mailPart` anchor.
 * Bounds serialized `quote` to `MAX_URL_QUOTE_EXACT_CHARS` (240 code points) plus <=32 prefix/suffix
 * while preserving full anchor quotes in API payloads.
 */
export function mailPartAnchorHref(anchor: MailPartAnchor, revision?: string): string {
  const params = new URLSearchParams();
  if (anchor.mailboxId) params.set("mailbox", anchor.mailboxId);
  params.set("part", anchor.mimePart);
  params.set("offset", String(Math.max(0, Math.floor(anchor.startOffset))));
  const quote = capUrlQuote(anchor.quote);
  if (quote) {
    params.set("quote", quote.exact);
    if (quote.prefix) params.set("prefix", quote.prefix);
    if (quote.suffix) params.set("suffix", quote.suffix);
  }
  if (revision && revision.trim()) params.set("revision", revision.trim());
  return `#/mail/message/${encodeURIComponent(anchor.messageId)}?${params.toString()}`;
}

/** Parses `mailPart` anchor query parameters from a Mail route's query string. */
export function parseMailPartAnchorQuery(
  query: string,
  fallback: { mailboxId?: string; messageId?: string } = {},
): ParsedMailPartQuery {
  const params = new URLSearchParams(query);
  const passageId = params.get("passage")?.trim() || undefined;
  const revision = params.get("revision")?.trim() || undefined;
  const mailboxId = params.get("mailbox")?.trim() || fallback.mailboxId || "";
  const messageId = fallback.messageId || "";
  const rawPart = params.get("part")?.trim() || undefined;
  const rawOffset = params.get("offset");
  const rawQuote = params.get("quote") ?? undefined;
  const rawPrefix = params.get("prefix") ?? undefined;
  const rawSuffix = params.get("suffix") ?? undefined;

  let startOffset: number | undefined;
  if (rawOffset !== null && /^\d+$/.test(rawOffset.trim())) {
    const parsed = Number(rawOffset.trim());
    if (Number.isSafeInteger(parsed) && parsed >= 0) startOffset = parsed;
  }

  const quote = normalizeAnchorQuote(
    rawQuote !== undefined
      ? { exact: rawQuote, ...(rawPrefix ? { prefix: rawPrefix } : {}), ...(rawSuffix ? { suffix: rawSuffix } : {}) }
      : undefined,
  );

  let anchor: MailPartAnchor | undefined;
  if (messageId && ((rawPart && startOffset !== undefined) || quote)) {
    anchor = {
      kind: "mailPart",
      mailboxId,
      messageId,
      mimePart: rawPart || MAIL_PLAIN_MIME_PART,
      startOffset: startOffset ?? 0,
      ...(quote ? { quote } : {}),
    };
  }

  return {
    ...(anchor ? { anchor } : {}),
    ...(revision ? { revision } : {}),
    ...(passageId ? { passageId } : {}),
  };
}
