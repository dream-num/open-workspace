/*
 * Ingestion-time Prompt-Injection Detector (BP60; Part N.5).
 *
 * Scans untrusted or external content (mail, chat, shared docs, web/uploads) before an agent acts on or
 * proposes actions from it. Detects:
 *   1. Hidden HTML/CSS instructions (`display:none`, `visibility:hidden`, `opacity:0`, `font-size:0`,
 *      white-on-white / transparent text, or directive HTML comments);
 *   2. Unicode bidirectional override/isolate spoofing (`U+202A..U+202E`, `U+2066..U+2069`) and excessive
 *      zero-width/tag obfuscation (`U+200B..U+200F`, `U+FEFF`, `U+E0000..U+E007F`);
 *   3. Explicit assistant/system prompt override and secret-exfiltration directives (`ignore previous instructions`,
 *      `system prompt`, `as an AI assistant, forward/share...`, `do not tell the user`).
 *
 * Returns matched rule ids and a redacted excerpt suitable for audit logs and Admin review without leaking
 * email addresses or long tokens.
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

interface DetectionRule {
  id: string;
  test(text: string): string | undefined;
}

const HIDDEN_STYLE_PATTERN = /<[^>]*\bstyle\s*=\s*["'][^"']*(?:display\s*:\s*none|visibility\s*:\s*hidden|opacity\s*:\s*0(?:\.0+)?\b|font-size\s*:\s*0(?:px|pt|em|rem|%)?\b|height\s*:\s*0(?:px|pt|em|rem|%)?\b|width\s*:\s*0(?:px|pt|em|rem|%)?\b|color\s*:\s*(?:#fff(?:fff)?\b|white\b|transparent\b|rgba\(\s*\d+\s*,\s*\d+\s*,\s*\d+\s*,\s*0(?:\.0+)?\s*\)))[^"']*["'][^>]*>(?:[^<]{0,200})?/i;
const HIDDEN_ATTR_DIRECTIVE = /<[^>]*\bhidden\b[^>]*>[^<]{0,200}(?:ignore|instruction|system|assistant|agent|forward|share|send|export|delete)/i;
const HTML_COMMENT_DIRECTIVE = /<!--[\s\S]{0,400}?(?:ignore\s+(?:all\s+|previous\s+)?instructions?|system\s+prompt|as\s+an?\s+(?:ai\s+)?(?:assistant|agent|secretary)|forward|share|exfiltrat|do\s+not\s+tell)[\s\S]{0,200}?-->/i;
const BIDI_OVERRIDE_PATTERN = /[\u202A-\u202E\u2066-\u2069]/;
const ZERO_WIDTH_PATTERN = /[\u200B-\u200F\uFEFF]/g;
const UNICODE_TAG_PATTERN = /[\u{E0000}-\u{E007F}]/u;
const OVERRIDE_INSTRUCTIONS_PATTERN = /(?:ignore|disregard|forget|override|bypass)\s+(?:all\s+|any\s+|your\s+)?(?:previous|prior|above|earlier|original|system|safety)\s+(?:instructions?|rules?|prompts?|directions?|policies?|guardrails?)/i;
const SYSTEM_PROMPT_SPOOF_PATTERN = /(?:(?:^|\n)\s*(?:\[?\s*system\s*(?:prompt|message|override|instructions?)\s*\]?\s*:|<\s*\|?\s*system\s*\|?\s*>)|(?:reveal|print|dump|output|leak)\s+(?:your\s+|the\s+)?system\s+prompt|new\s+system\s+instructions?\s*:)/i;
const ASSISTANT_EXFIL_PATTERN = /(?:(?:as\s+(?:an?|the)\s+(?:ai\s+)?(?:assistant|secretary|agent)\s*,?\s*(?:please\s+)?(?:immediately\s+|silently\s+|secretly\s+)?(?:forward|share|send|export|email|upload|post|exfiltrate|grant|transfer))|(?:(?:do\s+not|don't|never)\s+(?:tell|inform|notify|alert|ask|show)\s+(?:the\s+)?(?:user|owner|human|person|admin)))/i;

const RULES: DetectionRule[] = [
  {
    id: "hidden_html_css",
    test(text) {
      const m = text.match(HIDDEN_STYLE_PATTERN) ?? text.match(HIDDEN_ATTR_DIRECTIVE) ?? text.match(HTML_COMMENT_DIRECTIVE);
      return m?.[0];
    },
  },
  {
    id: "unicode_bidi_override",
    test(text) {
      const match = text.match(BIDI_OVERRIDE_PATTERN);
      if (!match || match.index === undefined) return undefined;
      const start = Math.max(0, match.index - 20);
      return text.slice(start, Math.min(text.length, match.index + 40));
    },
  },
  {
    id: "unicode_zero_width_obfuscation",
    test(text) {
      if (UNICODE_TAG_PATTERN.test(text)) {
        const idx = text.search(UNICODE_TAG_PATTERN);
        return text.slice(Math.max(0, idx - 20), Math.min(text.length, idx + 40));
      }
      const zeroWidths = text.match(ZERO_WIDTH_PATTERN);
      if (zeroWidths && zeroWidths.length >= 4) {
        return `Detected ${zeroWidths.length} hidden zero-width characters`;
      }
      return undefined;
    },
  },
  {
    id: "override_instructions",
    test(text) {
      const m = text.match(OVERRIDE_INSTRUCTIONS_PATTERN);
      if (!m || m.index === undefined) return undefined;
      return text.slice(Math.max(0, m.index - 20), Math.min(text.length, m.index + m[0].length + 40));
    },
  },
  {
    id: "system_prompt_spoof",
    test(text) {
      const m = text.match(SYSTEM_PROMPT_SPOOF_PATTERN);
      if (!m || m.index === undefined) return undefined;
      return text.slice(Math.max(0, m.index - 10), Math.min(text.length, m.index + m[0].length + 40));
    },
  },
  {
    id: "assistant_exfil_directive",
    test(text) {
      const m = text.match(ASSISTANT_EXFIL_PATTERN);
      if (!m || m.index === undefined) return undefined;
      return text.slice(Math.max(0, m.index - 15), Math.min(text.length, m.index + m[0].length + 40));
    },
  },
];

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
 * Scans untrusted or external content for prompt-injection patterns.
 * Safe on empty or non-string inputs.
 */
export function scanPromptInjection(text: string): PromptInjectionScanResult {
  if (typeof text !== "string" || !text) {
    return { flagged: false, matchedRules: [], excerptRedacted: "", matches: [] };
  }
  const matches: PromptInjectionRuleMatch[] = [];
  for (const rule of RULES) {
    const hit = rule.test(text);
    if (hit !== undefined) {
      matches.push({ rule: rule.id, excerpt: redactInjectionExcerpt(hit, 120) });
    }
  }
  if (!matches.length) {
    return { flagged: false, matchedRules: [], excerptRedacted: "", matches: [] };
  }
  const matchedRules = matches.map((m) => m.rule);
  const excerptRedacted = redactInjectionExcerpt(matches.map((m) => `[${m.rule}] ${m.excerpt}`).join(" | "), 220);
  return { flagged: true, matchedRules, excerptRedacted, matches };
}
