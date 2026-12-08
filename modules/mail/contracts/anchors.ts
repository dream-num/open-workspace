import { textOfHtml } from "@open-workspace/core/html-text";
import {
  normalizeAnchorQuote,
  type PassageAnchor,
  type PassageAnchorQuote,
} from "@open-workspace/core/knowledge";

/*
 * Mail paragraph anchors (BP87; Z.17 E.8, E.9): deterministic plain-text and HTML-part paragraph splitting,
 * UTF-16 offset tracking, normalized <=32-code-point quote extraction, and deep-link URL serialization shared
 * between Mail's server producer/resolver and Web Mail's client navigation.
 */

export const MAIL_MESSAGE_RESOURCE = "mail.message";
export const MAIL_PLAIN_MIME_PART = "text/plain";
export const MAIL_HTML_MIME_PART = "text/html";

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

export function normalizeMailBodyText(text: string): string {
  return text.replace(/\r\n?/g, "\n");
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
  const html = message.html ? normalizeMailBodyText(textOfHtml(message.html)) : "";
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

/**
 * Splits a normalized mail body part into trimmed paragraphs with exact UTF-16 `startOffset` / `endOffset`
 * positions and normalized `PassageAnchorQuote` values (`prefix` / `suffix` bounded to 32 code points).
 */
export function splitMailParagraphs(
  body: string,
  mimePart: string,
  mode: "blank-lines-or-lines" | "lines" = isHtmlMimePart(mimePart) ? "lines" : "blank-lines-or-lines",
): MailBodyParagraph[] {
  const normalized = normalizeMailBodyText(body);
  if (!normalized.trim()) return [];
  const separator = mode === "lines"
    ? /\n+/g
    : (/\n[ \t]*\n+/.test(normalized) ? /\n[ \t]*\n+/g : /\n+/g);
  const paragraphs: MailBodyParagraph[] = [];
  let cursor = 0;
  let index = 0;
  const pushSlice = (rawStart: number, rawEnd: number) => {
    let startOffset = rawStart;
    let endOffset = rawEnd;
    while (startOffset < endOffset && /\s/.test(normalized[startOffset])) startOffset++;
    while (endOffset > startOffset && /\s/.test(normalized[endOffset - 1])) endOffset--;
    if (endOffset <= startOffset) return;
    const text = normalized.slice(startOffset, endOffset);
    const quote = normalizeAnchorQuote({
      exact: text,
      prefix: startOffset > 0 ? normalized.slice(0, startOffset) : undefined,
      suffix: endOffset < normalized.length ? normalized.slice(endOffset) : undefined,
    });
    if (!quote) return;
    paragraphs.push({ mimePart, index: index++, startOffset, endOffset, text, quote });
  };

  for (const match of normalized.matchAll(separator)) {
    const matchIndex = match.index ?? 0;
    pushSlice(cursor, matchIndex);
    cursor = matchIndex + match[0].length;
  }
  pushSlice(cursor, normalized.length);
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
  const htmlBody = message.html ? normalizeMailBodyText(textOfHtml(message.html)) : "";
  const parts = new Map<string, string>();
  const paragraphs: MailBodyParagraph[] = [];

  if (htmlBody.trim().length > 0) {
    parts.set(MAIL_HTML_MIME_PART, htmlBody);
    const htmlParagraphs = splitMailParagraphs(htmlBody, MAIL_HTML_MIME_PART, "lines");
    paragraphs.push(...htmlParagraphs);
    if (plainBody.trim().length > 0) {
      parts.set(MAIL_PLAIN_MIME_PART, plainBody);
      const htmlTexts = new Set(htmlParagraphs.map((entry) => entry.text));
      for (const entry of splitMailParagraphs(plainBody, MAIL_PLAIN_MIME_PART, "blank-lines-or-lines")) {
        if (!htmlTexts.has(entry.text)) paragraphs.push(entry);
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
  const quote = normalizeAnchorQuote({
    exact: params.text,
    prefix: params.startOffset > 0 ? params.partText.slice(0, params.startOffset) : undefined,
    suffix: params.startOffset + params.text.length < params.partText.length
      ? params.partText.slice(params.startOffset + params.text.length)
      : undefined,
  });
  return {
    kind: "mailPart",
    mailboxId: params.mailboxId,
    messageId: params.messageId,
    mimePart: params.mimePart,
    startOffset: params.startOffset,
    ...(quote ? { quote } : {}),
  };
}

/** Builds the canonical Web Mail hash URL that navigates straight to a `mailPart` anchor. */
export function mailPartAnchorHref(anchor: MailPartAnchor, revision?: string): string {
  const params = new URLSearchParams();
  if (anchor.mailboxId) params.set("mailbox", anchor.mailboxId);
  params.set("part", anchor.mimePart);
  params.set("offset", String(Math.max(0, Math.floor(anchor.startOffset))));
  const quote = normalizeAnchorQuote(anchor.quote);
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
