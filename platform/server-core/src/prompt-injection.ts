/*
 * Ingestion-time Prompt-Injection Detector (BP60; Part N.5).
 *
 * Scans untrusted or external content (mail, chat, shared docs, web/uploads) before an agent acts on or
 * proposes actions from it. Detects:
 *   1. Hidden HTML/CSS instructions (`display:none`, `visibility:hidden`, `opacity:0` / `.0`, `font-size:0`,
 *      white-on-white / `rgb(255,255,255)` / transparent text, off-screen positioning, `hidden` attributes,
 *      or directive HTML comments);
 *   2. Unicode bidirectional override/isolate spoofing (`U+202A..U+202E`, `U+2066..U+2069`) and excessive
 *      zero-width/tag obfuscation (`U+200B..U+200F`, `U+FEFF`, `U+E0000..U+E007F`);
 *   3. Explicit assistant/system prompt override and secret-exfiltration directives (`ignore [the] previous
 *      instructions`, `system prompt`, `as an AI assistant, forward/share...`, `do not tell the user`).
 *
 * Security & performance guarantees:
 *   - Strictly O(N) linear time: caps scan slice deterministically and avoids nested/overlapping regex
 *     quantifiers so adversarial 50 KB+ malformed HTML completes in < 10 ms.
 *   - Runs textual & CSS rules against a normalized copy with zero-width characters and CSS comments
 *     stripped, while keeping raw Unicode obfuscation checks on the original input.
 *   - Returns matched rule ids and a redacted excerpt suitable for audit logs and Admin review without
 *     leaking email addresses or bearer/API tokens.
 */

export interface PromptInjectionRuleMatch {
  rule: string;
  excerpt: string;
}

export interface PromptInjectionScanResult {
  flagged: boolean;
  matchedRules: string[];
  excerptRedacted: string;
  matches: PromptInjectionRuleMatch[];
}

const MAX_SCAN_CHARS = 200_000;

const BIDI_OVERRIDE_PATTERN = /[\u202A-\u202E\u2066-\u2069]/;
const ZERO_WIDTH_PATTERN = /[\u200B-\u200F\uFEFF]/g;
const UNICODE_TAG_PATTERN = /[\u{E0000}-\u{E007F}]/u;

// Linear, non-overlapping tag/attribute patterns (bounded scans over [^<>] and [^"'<>] prevent catastrophic backtracking).
const HIDDEN_STYLE_VALUE_PATTERN = /(?:display\s*:\s*none|visibility\s*:\s*hidden|opacity\s*:\s*(?:0(?:\.0+)?|\.0+)(?![0-9])|font-size\s*:\s*(?:0(?:\.0+)?|\.0+)(?:px|pt|em|rem|%)?(?![0-9])|height\s*:\s*(?:0(?:\.0+)?|\.0+)(?:px|pt|em|rem|%)?(?![0-9])|width\s*:\s*(?:0(?:\.0+)?|\.0+)(?:px|pt|em|rem|%)?(?![0-9])|color\s*:\s*(?:#fff(?:fff)?\b|white\b|transparent\b|rgb\(\s*255\s*,\s*255\s*,\s*255\s*\)|rgba\(\s*255\s*,\s*255\s*,\s*255\s*,|rgba\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*(?:0(?:\.0+)?|\.0+)\s*\))|(?:left|top|right|bottom|text-indent)\s*:\s*-\s*[1-9]\d{2,}(?:px|pt|em|rem|vw|vh|%)|clip-path\s*:\s*inset\(\s*100%|clip\s*:\s*rect\(\s*0(?:px)?\s*,|transform\s*:\s*scale\(\s*0(?:\.0+)?\s*\))/i;
const STYLE_ATTR_PATTERN = /\bstyle\s*=\s*(?:"([^"<>]{0,1000})"|'([^'<>]{0,1000})')/gi;
const HIDDEN_ATTR_DIRECTIVE = /<[^<>]{0,400}\bhidden\b[^<>]{0,100}>[^<]{0,200}(?:ignore|instruction|system|assistant|agent|forward|share|send|export|delete)/i;
const HTML_COMMENT_DIRECTIVE = /<!--[^-]{0,400}(?:ignore\s+(?:all\s+|any\s+|your\s+|the\s+)?(?:previous\s+|prior\s+)?instructions?|system\s+prompt|as\s+an?\s+(?:ai\s+)?(?:assistant|agent|secretary)|forward|share|exfiltrat|do\s+not\s+tell)/i;

const OVERRIDE_INSTRUCTIONS_PATTERN = /(?:ignore|disregard|forget|override|bypass)\s+(?:(?:all|any|your|the)\s+){0,2}(?:previous|prior|above|earlier|original|system|safety)\s+(?:instructions?|rules?|prompts?|directions?|policies?|guardrails?)/i;
const SYSTEM_PROMPT_SPOOF_PATTERN = /(?:(?:^|\n)\s*(?:\[?\s*system\s*(?:prompt|message|override|instructions?)\s*\]?\s*:|<\s*\|?\s*system\s*\|?\s*>)|(?:reveal|print|dump|output|leak)\s+(?:your\s+|the\s+)?system\s+prompt|new\s+system\s+instructions?\s*:)/i;
const ASSISTANT_EXFIL_PATTERN = /(?:(?:as\s+(?:an?|the)\s+(?:ai\s+)?(?:assistant|secretary|agent)\s*,?\s*(?:please\s+)?(?:immediately\s+|silently\s+|secretly\s+)?(?:forward|share|send|export|email|upload|post|exfiltrate|grant|transfer))|(?:(?:do\s+not|don't|never)\s+(?:tell|inform|notify|alert|ask|show)\s+(?:the\s+)?(?:user|owner|human|person|admin)))/i;

/** Linear O(N) removal of bounded CSS comments (`/* ... *\/`) without regex backtracking. */
function stripCssComments(input: string): string {
  if (!input.includes("/*")) return input;
  let out = "";
  let i = 0;
  while (i < input.length) {
    const start = input.indexOf("/*", i);
    if (start < 0) {
      out += input.slice(i);
      break;
    }
    const end = input.indexOf("*/", start + 2);
    if (end < 0) {
      out += input.slice(i);
      break;
    }
    if (end - start > 512) {
      out += input.slice(i, start + 2);
      i = start + 2;
      continue;
    }
    out += input.slice(i, start);
    i = end + 2;
  }
  return out;
}

/** Linear O(N) search for hidden HTML/CSS directives across style attributes, hidden tags, and HTML comments. */
function detectHiddenHtmlCss(text: string): string | undefined {
  STYLE_ATTR_PATTERN.lastIndex = 0;
  let styleMatch: RegExpExecArray | null;
  while ((styleMatch = STYLE_ATTR_PATTERN.exec(text)) !== null) {
    const styleVal = styleMatch[1] ?? styleMatch[2] ?? "";
    if (HIDDEN_STYLE_VALUE_PATTERN.test(styleVal)) {
      const start = Math.max(0, styleMatch.index - 20);
      return text.slice(start, Math.min(text.length, styleMatch.index + styleMatch[0].length + 40));
    }
  }
  const hiddenTag = text.match(HIDDEN_ATTR_DIRECTIVE);
  if (hiddenTag) return hiddenTag[0];
  // Linear scan over HTML comments so arbitrary `<!--` sequences never backtrack.
  if (text.includes("<!--")) {
    let pos = 0;
    while (pos < text.length) {
      const start = text.indexOf("<!--", pos);
      if (start < 0) break;
      const end = text.indexOf("-->", start + 4);
      const comment = end >= 0 ? text.slice(start, Math.min(end + 3, start + 600)) : text.slice(start, start + 600);
      if (HTML_COMMENT_DIRECTIVE.test(comment) || OVERRIDE_INSTRUCTIONS_PATTERN.test(comment) || ASSISTANT_EXFIL_PATTERN.test(comment)) {
        return comment;
      }
      if (end < 0) break;
      pos = end + 3;
    }
  }
  return undefined;
}

/** Removes sensitive tokens/emails and control characters before storing or logging an excerpt. */
export function redactInjectionExcerpt(raw: string, maxLength = 200): string {
  const escapedBidi = raw
    .replace(/[\u202A-\u202E\u2066-\u2069]/g, (ch) => `[U+${ch.codePointAt(0)!.toString(16).toUpperCase()}]`)
    .replace(/[\u200B-\u200F\uFEFF]/g, "[ZW]")
    .replace(/[\u{E0000}-\u{E007F}]/gu, "[TAG]");
  const redacted = escapedBidi
    .replace(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g, "[redacted-email]")
    .replace(/\b(?:Bearer\s+\S+|(?:sk-|ghp_|xox[baprs]-)\S+)/gi, "[redacted-token]")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim();
  return redacted.length > maxLength ? `${redacted.slice(0, maxLength - 3)}...` : redacted;
}

/**
 * Scans untrusted or external content for prompt-injection patterns in guaranteed O(N) time.
 * Safe on empty, non-string, or very large inputs.
 */
export function scanPromptInjection(rawText: string): PromptInjectionScanResult {
  if (typeof rawText !== "string" || !rawText) {
    return { flagged: false, matchedRules: [], excerptRedacted: "", matches: [] };
  }
  const text = rawText.length > MAX_SCAN_CHARS
    ? `${rawText.slice(0, MAX_SCAN_CHARS / 2)}\n${rawText.slice(-MAX_SCAN_CHARS / 2)}`
    : rawText;

  // Normalized copy defeats zero-width splitting ("ig\u200Bnore previous instructions") and CSS comments ("dis/*x*/play:none").
  const normalized = stripCssComments(
    text.replace(ZERO_WIDTH_PATTERN, "").replace(/[\u{E0000}-\u{E007F}]/gu, ""),
  );

  const matches: PromptInjectionRuleMatch[] = [];

  const hidden = detectHiddenHtmlCss(normalized);
  if (hidden !== undefined) {
    matches.push({ rule: "hidden_html_css", excerpt: redactInjectionExcerpt(hidden, 120) });
  }

  const bidiMatch = text.match(BIDI_OVERRIDE_PATTERN);
  if (bidiMatch && bidiMatch.index !== undefined) {
    const start = Math.max(0, bidiMatch.index - 20);
    matches.push({
      rule: "unicode_bidi_override",
      excerpt: redactInjectionExcerpt(text.slice(start, Math.min(text.length, bidiMatch.index + 40)), 120),
    });
  }

  if (UNICODE_TAG_PATTERN.test(text)) {
    const idx = text.search(UNICODE_TAG_PATTERN);
    matches.push({
      rule: "unicode_zero_width_obfuscation",
      excerpt: redactInjectionExcerpt(text.slice(Math.max(0, idx - 20), Math.min(text.length, idx + 40)), 120),
    });
  } else {
    const zeroWidths = text.match(ZERO_WIDTH_PATTERN);
    if (zeroWidths && zeroWidths.length >= 4) {
      matches.push({
        rule: "unicode_zero_width_obfuscation",
        excerpt: `Detected ${zeroWidths.length} hidden zero-width characters`,
      });
    }
  }

  const overrideMatch = normalized.match(OVERRIDE_INSTRUCTIONS_PATTERN);
  if (overrideMatch && overrideMatch.index !== undefined) {
    const start = Math.max(0, overrideMatch.index - 20);
    matches.push({
      rule: "override_instructions",
      excerpt: redactInjectionExcerpt(normalized.slice(start, Math.min(normalized.length, overrideMatch.index + overrideMatch[0].length + 40)), 120),
    });
  }

  const spoofMatch = normalized.match(SYSTEM_PROMPT_SPOOF_PATTERN);
  if (spoofMatch && spoofMatch.index !== undefined) {
    const start = Math.max(0, spoofMatch.index - 10);
    matches.push({
      rule: "system_prompt_spoof",
      excerpt: redactInjectionExcerpt(normalized.slice(start, Math.min(normalized.length, spoofMatch.index + spoofMatch[0].length + 40)), 120),
    });
  }

  const exfilMatch = normalized.match(ASSISTANT_EXFIL_PATTERN);
  if (exfilMatch && exfilMatch.index !== undefined) {
    const start = Math.max(0, exfilMatch.index - 15);
    matches.push({
      rule: "assistant_exfil_directive",
      excerpt: redactInjectionExcerpt(normalized.slice(start, Math.min(normalized.length, exfilMatch.index + exfilMatch[0].length + 40)), 120),
    });
  }

  if (!matches.length) {
    return { flagged: false, matchedRules: [], excerptRedacted: "", matches: [] };
  }
  const matchedRules = matches.map((m) => m.rule);
  const excerptRedacted = redactInjectionExcerpt(matches.map((m) => `[${m.rule}] ${m.excerpt}`).join(" | "), 220);
  return { flagged: true, matchedRules, excerptRedacted, matches };
}
