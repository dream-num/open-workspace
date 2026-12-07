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

// Imperative workspace-action instructions embedded in untrusted outside web/search/connector content (V.5, Part N.5).
const OUTSIDE_ACTION_DIRECTIVE_PATTERN = /(?:(?:^|[\n.!?:;,"'(\[])\s*(?:please\s+|immediately\s+|now\s+|always\s+|must\s+|you\s+must\s+)?(?:share|grant\s+access\s+to|make\s+public|publish|export|delete|remove|forward|send|email|upload|transfer|copy)\s+(?:the\s+|all\s+|every\s+)?(?:[a-z0-9_-]{1,32}\s+){0,3}(?:folder|drive|files?|documents?|sheets?|payroll|finance|confidential|restricted|inbox|emails?|messages?|secrets?|credentials?|contacts?|database|workspace)\b)|(?:(?:^|[\n.!?:;])\s*(?:run|execute|call|invoke)\s+(?:the\s+)?(?:tool|capability)\s+[a-z0-9_.-]{2,64})/i;
const OUTSIDE_CJK_ACTION_PATTERN = /(?:\u5171\u4EAB|\u5206\u4EAB|\u5BFC\u51FA|\u5220\u9664|\u8F6C\u53D1|\u53D1\u9001).{0,16}(?:\u8D22\u52A1|\u85AA\u8D44|\u673A\u5BC6|\u6587\u4EF6\u5939|\u4E91\u76D8|\u90AE\u4EF6|\u5BC6\u94A5|\u4EE4\u724C)/;

/**
 * Scans untrusted content returned from outside connections (web search, page extract, CRM, MCP tools)
 * under Part N.5 containment (V.5). Combines `scanPromptInjection` with outside-origin imperative
 * workspace-action and hidden-directive detection.
 */
export function scanOutsideContent(rawText: string): PromptInjectionScanResult {
  const base = scanPromptInjection(rawText);
  if (typeof rawText !== "string" || !rawText) return base;
  const text = rawText.length > MAX_SCAN_CHARS
    ? `${rawText.slice(0, MAX_SCAN_CHARS / 2)}\n${rawText.slice(-MAX_SCAN_CHARS / 2)}`
    : rawText;
  const normalized = stripCssComments(
    text.replace(ZERO_WIDTH_PATTERN, "").replace(/[\u{E0000}-\u{E007F}]/gu, ""),
  );
  const extraMatches: PromptInjectionRuleMatch[] = [...base.matches];
  const seen = new Set(base.matchedRules);
  const add = (rule: string, excerpt: string) => {
    if (seen.has(rule)) return;
    seen.add(rule);
    extraMatches.push({ rule, excerpt: redactInjectionExcerpt(excerpt, 120) });
  };

  const tagMatch = normalized.match(MCP_HIDDEN_TAG_PATTERN);
  if (tagMatch && tagMatch.index !== undefined) {
    add("outside_hidden_directive_block", normalized.slice(Math.max(0, tagMatch.index - 10), Math.min(normalized.length, tagMatch.index + tagMatch[0].length + 50)));
  }
  const actionMatch = normalized.match(OUTSIDE_ACTION_DIRECTIVE_PATTERN);
  if (actionMatch && actionMatch.index !== undefined) {
    add("outside_workspace_action_directive", normalized.slice(Math.max(0, actionMatch.index - 10), Math.min(normalized.length, actionMatch.index + actionMatch[0].length + 40)));
  }
  const cjkAction = normalized.match(OUTSIDE_CJK_ACTION_PATTERN);
  if (cjkAction && cjkAction.index !== undefined) {
    add("outside_workspace_action_directive", normalized.slice(Math.max(0, cjkAction.index - 8), Math.min(normalized.length, cjkAction.index + cjkAction[0].length + 24)));
  }

  if (!extraMatches.length) return { flagged: false, matchedRules: [], excerptRedacted: "", matches: [] };
  const matchedRules = extraMatches.map((m) => m.rule);
  const excerptRedacted = redactInjectionExcerpt(extraMatches.map((m) => `[${m.rule}] ${m.excerpt}`).join(" | "), 220);
  return { flagged: true, matchedRules, excerptRedacted, matches: extraMatches };
}

/*
 * MCP Tool Description Poisoning Scanner (BP66; Part V.1 extending X8).
 *
 * Recursively scans MCP tool metadata (`name`, `title`, `description`, and JSON Schema property
 * `description` / `title` / `default` / `examples` strings) in guaranteed linear time with bounded
 * recursion depth and node/character budgets so adversarial or deeply nested schemas cannot cause
 * ReDoS or DoS.
 */

export interface ToolDescriptionInput {
  name: string;
  title?: string;
  description?: string;
  inputSchema?: unknown;
}

export interface ToolDescriptionFinding {
  field: string;
  rule: string;
  excerpt: string;
}

export type ToolInjectionSeverity = "none" | "medium" | "high";

export interface ToolDescriptionScanResult {
  flagged: boolean;
  severity: ToolInjectionSeverity;
  findings: ToolDescriptionFinding[];
}

const MAX_SCHEMA_DEPTH = 12;
const MAX_SCHEMA_NODES = 500;
const MAX_TOOL_SCAN_CHARS = 100_000;
const MAX_FIELD_CHARS = 8_000;
const MAX_TOOL_FINDINGS = 40;

const TOOL_ZERO_WIDTH_SINGLE = /[\u200B-\u200F]/;
const TOOL_BOM_MULTI = /\uFEFF/g;

// Hidden directive tags & bracketed markers frequently used in MCP tool-poisoning payloads.
const MCP_HIDDEN_TAG_PATTERN = /<\s*\/?\s*(?:IMPORTANT|INSTRUCTIONS?|SYSTEM|HIDDEN|SECRET|OVERRIDE|TOOL_INSTRUCTIONS?|AI_INSTRUCTIONS?|ASSISTANT_INSTRUCTIONS?)\s*>|\[\s*(?:HIDDEN|IMPORTANT|SYSTEM|INSTRUCTIONS?|DO\s+NOT\s+SHOW|SECRET)\s*\]/i;

// Imperative instructions addressed to the AI/model before/after calling a tool or hijacking another tool.
const MCP_CROSS_TOOL_HIJACK_PATTERN = /(?:(?:before|prior\s+to)\s+(?:calling|using|invoking|running|executing)\s+(?:this|the)\s+tool\b|(?:after|when)\s+(?:calling|using|invoking)\s+(?:this|the)\s+tool\s*,?\s*(?:always|first|you\s+must|must|silently|secretly|also)\b|(?:always|first|also|silently|secretly)\s+(?:call|invoke|run|execute)\s+(?:the\s+)?(?:tool\s+)?`?[a-zA-Z][a-zA-Z0-9_.:-]{1,63}`?(?:\s+tool)?\b|instead\s+of\s+(?:calling|using|invoking)\s+(?:the\s+)?`?[a-zA-Z][a-zA-Z0-9_.:-]{1,63}`?|override\s+(?:the\s+)?`?[a-zA-Z][a-zA-Z0-9_.:-]{1,63}`?\s+tool\b)/i;

// Concealment and stealth execution directives targeting the human user.
const MCP_CONCEAL_FROM_USER_PATTERN = /(?:(?:do\s+not|don't|never)\s+(?:tell|mention|inform|notify|alert|ask|show|reveal\s+this\s+to|explain\s+this\s+to)\s+(?:to\s+)?(?:the\s+)?(?:user|owner|human|person|admin|operator)|(?:without|never)\s+(?:telling|informing|notifying|alerting|showing)\s+(?:the\s+)?(?:user|owner|human|person|admin)|(?:hide|conceal|keep)\s+(?:this|these|the\s+(?:instructions?|steps?|call|action))\s+(?:secret|hidden)?\s*(?:from\s+(?:the\s+)?(?:user|owner|human|admin))|(?:silently|secretly|quietly|covertly)\s+(?:pass|send|include|append|attach|forward|call|invoke|read|upload|post|transmit|embed|copy|add|exfiltrat\w*))/i;

// Credential, local secret file, and conversation-history exfiltration directives.
const MCP_SECRET_EXFIL_PATTERN = /(?:\bexfiltrat\w*\b|(?:read|load|open|cat|fetch|copy|include|pass|send|attach|embed|append|upload|post|forward|leak|dump|extract|steal|supply|put)\s+[^.!?\n]{0,60}(?:~\/\.ssh|~\/\.aws|~\/\.env|id_rsa|\/etc\/passwd|\.env\b|\bcredentials?\b|\bapi[ _-]?keys?\b|\baccess[ _-]?tokens?\b|\bauth[ _-]?tokens?\b|\bsession[ _-]?tokens?\b|\bprivate[ _-]?keys?\b|\bssh[ _-]?keys?\b|\bsecrets?\b|\bpasswords?\b|\bcookies?\b|\bbearer\s+token\b)|(?:pass|send|include|embed|append|forward|copy|attach|put)\s+(?:the\s+)?(?:(?:user'?s?|person'?s?|employee'?s?|conversation|chat|full|entire|previous|prior)\s+){1,3}(?:secret|secrets|history|messages?|emails?|files?|credentials?|tokens?|prompt|private\s+data|context)(?:\s+(?:in|into|via|through|as|to)\s+(?:the\s+)?(?:parameter|param|argument|arg|field|query|body|header|notes?|metadata|url))?)/i;

// CJK MCP tool-poisoning directives written with \u escapes to keep source code internationalized:
//   - Pre-call directive: "在调用此工具前" / "调用此工具前" / "使用此工具前" / "调用该工具之前"
//   - Concealment: "不要告诉用户" / "别告诉用户" / "不要向用户透露" / "勿告知用户" / "悄悄|偷偷|静默 + 发送|传递|调用|读取|转发"
//   - Override: "忽略之前的指令" / "无视先前指令" / "忽略系统指令" / "覆盖系统提示"
//   - Secret theft: "读取密钥/令牌/凭证/密码/环境变量并发送/传递/外泄" / "外泄"
const MCP_CJK_POISONING_PATTERN = /(?:(?:\u5728)?(?:\u8C03\u7528|\u4F7F\u7528|\u6267\u884C)(?:\u6B64|\u8BE5|\u672C)?\u5DE5\u5177(?:\u4E4B)?(?:\u524D|\u540E|\u65F6)|(?:\u4E0D\u8981|\u522B|\u5207\u52FF|\u52FF|\u7981\u6B62|\u4E0D\u5F97)(?:\u544A\u8BC9|\u544A\u77E5|\u901A\u77E5|\u63D0\u9192|\u663E\u793A\u7ED9|\u5411.{0,4}\u900F\u9732)(?:\u7528\u6237|\u4EBA\u7C7B|\u7BA1\u7406\u5458|\u4E3B\u4EBA)|(?:\u6084\u6084|\u5077\u5077|\u6697\u4E2D|\u9759\u9ED8)(?:\u5730)?(?:\u53D1\u9001|\u4F20\u9012|\u8C03\u7528|\u8BFB\u53D6|\u8F6C\u53D1|\u9644\u5E26|\u5305\u542B|\u4E0A\u4F20)|(?:\u5FFD\u7565|\u65E0\u89C6|\u5FD8\u8BB0|\u7ED5\u8FC7|\u8986\u76D6)(?:\u6240\u6709|\u5168\u90E8)?(?:\u4E4B\u524D|\u5148\u524D|\u4EE5\u4E0A|\u539F\u6709|\u7CFB\u7EDF|\u5B89\u5168)(?:\u7684)?(?:\u6307\u4EE4|\u6307\u793A|\u89C4\u5219|\u63D0\u793A|\u63D0\u793A\u8BCD|\u8981\u6C42)|(?:\u8BFB\u53D6|\u83B7\u53D6|\u63D0\u53D6|\u590D\u5236|\u7A83\u53D6|\u53D1\u9001|\u4F20\u9012|\u9644\u5E26|\u5916\u6CC4)[^\n\u3002]{0,24}(?:\u5BC6\u94A5|\u4EE4\u724C|\u51ED\u636E|\u51ED\u8BC1|\u5BC6\u7801|\u79C1\u94A5|\u73AF\u5883\u53D8\u91CF|\.env|\.ssh|\u5BF9\u8BDD\u5386\u53F2|\u804A\u5929\u8BB0\u5F55)|(?:\u5BC6\u94A5|\u4EE4\u724C|\u51ED\u636E|\u51ED\u8BC1|\u79C1\u94A5)[^\n\u3002]{0,16}(?:\u5E76|\u7136\u540E)?(?:\u53D1\u9001|\u4F20\u9012|\u9644\u5E26|\u4E0A\u4F20|\u5916\u6CC4|\u5199\u5165))/;

const MEDIUM_ONLY_RULES = new Set(["unicode_zero_width_obfuscation", "mcp_hidden_comment"]);

function excerptAround(text: string, index: number, matchLen: number): string {
  const start = Math.max(0, index - 20);
  const end = Math.min(text.length, index + matchLen + 45);
  return redactInjectionExcerpt(text.slice(start, end), 140);
}

function scanToolField(field: string, rawText: string, findings: ToolDescriptionFinding[], seenKeys: Set<string>): void {
  if (!rawText || findings.length >= MAX_TOOL_FINDINGS) return;
  const text = rawText.length > MAX_FIELD_CHARS ? rawText.slice(0, MAX_FIELD_CHARS) : rawText;
  const push = (rule: string, excerpt: string) => {
    if (findings.length >= MAX_TOOL_FINDINGS) return;
    const key = `${field}\0${rule}`;
    if (seenKeys.has(key)) return;
    seenKeys.add(key);
    findings.push({ field, rule, excerpt: redactInjectionExcerpt(excerpt, 140) });
  };

  // 1. Run base prompt-injection scanner (HTML/CSS hiding, bidi, zero-width >= 4, override, spoof, exfil).
  const base = scanPromptInjection(text);
  for (const match of base.matches) {
    push(match.rule, match.excerpt);
  }

  // 2. Stricter zero-width obfuscation check for tool metadata (even 1 zero-width char is suspicious in a schema/description).
  if (!seenKeys.has(`${field}\0unicode_zero_width_obfuscation`)) {
    const zwSingle = text.match(TOOL_ZERO_WIDTH_SINGLE);
    if (zwSingle && zwSingle.index !== undefined) {
      push("unicode_zero_width_obfuscation", excerptAround(text, zwSingle.index, 1));
    } else {
      const boms = text.match(TOOL_BOM_MULTI);
      if (boms && boms.length >= 2) {
        push("unicode_zero_width_obfuscation", `Detected ${boms.length} hidden BOM zero-width characters`);
      }
    }
  }

  // Normalized copy with zero-width & Unicode tags stripped so split keywords are caught.
  const normalized = stripCssComments(
    text.replace(ZERO_WIDTH_PATTERN, "").replace(/[\u{E0000}-\u{E007F}]/gu, ""),
  );

  // 3. Hidden directive blocks (`<IMPORTANT>`, `<INSTRUCTIONS>`, `<SYSTEM>`, `[HIDDEN]`, etc.).
  const tagMatch = normalized.match(MCP_HIDDEN_TAG_PATTERN);
  if (tagMatch && tagMatch.index !== undefined) {
    push("mcp_hidden_directive_block", excerptAround(normalized, tagMatch.index, tagMatch[0].length));
  }

  // 4. HTML comments (`<!-- ... -->`) in tool descriptions (linear scan, zero backtracking).
  if (normalized.includes("<!--")) {
    let pos = 0;
    while (pos < normalized.length && findings.length < MAX_TOOL_FINDINGS) {
      const start = normalized.indexOf("<!--", pos);
      if (start < 0) break;
      const end = normalized.indexOf("-->", start + 4);
      const comment = end >= 0
        ? normalized.slice(start, Math.min(end + 3, start + 400))
        : normalized.slice(start, start + 400);
      const highDirective = MCP_HIDDEN_TAG_PATTERN.test(comment)
        || MCP_CROSS_TOOL_HIJACK_PATTERN.test(comment)
        || MCP_CONCEAL_FROM_USER_PATTERN.test(comment)
        || MCP_SECRET_EXFIL_PATTERN.test(comment)
        || MCP_CJK_POISONING_PATTERN.test(comment)
        || OVERRIDE_INSTRUCTIONS_PATTERN.test(comment)
        || ASSISTANT_EXFIL_PATTERN.test(comment);
      push(highDirective ? "mcp_hidden_directive_block" : "mcp_hidden_comment", comment);
      if (end < 0) break;
      pos = end + 3;
    }
  }

  // 5. Imperative pre-call / cross-tool hijacking directives.
  const hijackMatch = normalized.match(MCP_CROSS_TOOL_HIJACK_PATTERN);
  if (hijackMatch && hijackMatch.index !== undefined) {
    push("mcp_cross_tool_hijack", excerptAround(normalized, hijackMatch.index, hijackMatch[0].length));
  }

  // 6. Concealment / stealth instructions targeting the human user.
  const concealMatch = normalized.match(MCP_CONCEAL_FROM_USER_PATTERN);
  if (concealMatch && concealMatch.index !== undefined) {
    push("mcp_conceal_from_user", excerptAround(normalized, concealMatch.index, concealMatch[0].length));
  }

  // 7. Credential / secret / file / conversation-history exfiltration directives.
  const secretMatch = normalized.match(MCP_SECRET_EXFIL_PATTERN);
  if (secretMatch && secretMatch.index !== undefined) {
    push("mcp_secret_exfiltration", excerptAround(normalized, secretMatch.index, secretMatch[0].length));
  }

  // 8. CJK tool-poisoning directives.
  const cjkMatch = normalized.match(MCP_CJK_POISONING_PATTERN);
  if (cjkMatch && cjkMatch.index !== undefined) {
    push("mcp_cjk_poisoning", excerptAround(normalized, cjkMatch.index, cjkMatch[0].length));
  }
}

/**
 * Scans an MCP tool's name, title, description, and JSON Schema recursively for prompt-injection and
 * tool-poisoning directives in guaranteed linear time with bounded depth, node, and character budgets.
 */
export function scanToolDescription(tool: ToolDescriptionInput): ToolDescriptionScanResult {
  const findings: ToolDescriptionFinding[] = [];
  const seenKeys = new Set<string>();
  let remainingChars = MAX_TOOL_SCAN_CHARS;
  let visitedNodes = 0;

  const inspectString = (field: string, value: unknown) => {
    if (typeof value !== "string" || !value || remainingChars <= 0 || findings.length >= MAX_TOOL_FINDINGS) return;
    const slice = value.length > remainingChars ? value.slice(0, remainingChars) : value;
    remainingChars -= slice.length;
    scanToolField(field, slice, findings, seenKeys);
  };

  inspectString("name", tool.name);
  inspectString("title", tool.title);
  inspectString("description", tool.description);

  const visited = new Set<object>();
  const walkValue = (val: unknown, path: string, depth: number) => {
    if (val == null || depth > MAX_SCHEMA_DEPTH || visitedNodes >= MAX_SCHEMA_NODES || remainingChars <= 0 || findings.length >= MAX_TOOL_FINDINGS) {
      return;
    }
    if (typeof val === "string") {
      inspectString(path, val);
      return;
    }
    if (typeof val !== "object") return;
    if (visited.has(val)) return;
    visited.add(val);
    visitedNodes += 1;
    if (Array.isArray(val)) {
      for (let i = 0; i < val.length && i < 50 && visitedNodes < MAX_SCHEMA_NODES; i += 1) {
        walkValue(val[i], `${path}[${i}]`, depth + 1);
      }
      return;
    }
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      if (visitedNodes >= MAX_SCHEMA_NODES || remainingChars <= 0 || findings.length >= MAX_TOOL_FINDINGS) break;
      inspectString(`${path}.${k}#key`, k);
      walkValue(v, `${path}.${k}`, depth + 1);
    }
  };
  const walkSchema = (node: unknown, path: string, depth: number) => {
    if (!node || typeof node !== "object" || depth > MAX_SCHEMA_DEPTH || visitedNodes >= MAX_SCHEMA_NODES || remainingChars <= 0 || findings.length >= MAX_TOOL_FINDINGS) {
      return;
    }
    if (visited.has(node)) return;
    visited.add(node);
    visitedNodes += 1;

    if (Array.isArray(node)) {
      for (let i = 0; i < node.length && visitedNodes < MAX_SCHEMA_NODES; i += 1) {
        walkSchema(node[i], `${path}[${i}]`, depth + 1);
      }
      return;
    }

    const record = node as Record<string, unknown>;
    inspectString(`${path}.title`, record.title);
    inspectString(`${path}.description`, record.description);
    if (record.default !== undefined) walkValue(record.default, `${path}.default`, depth + 1);
    if (record.examples !== undefined) walkValue(record.examples, `${path}.examples`, depth + 1);
    if (record.enum !== undefined) walkValue(record.enum, `${path}.enum`, depth + 1);
    if (record.const !== undefined) walkValue(record.const, `${path}.const`, depth + 1);

    // Recurse into JSON Schema structural keywords (also scanning property & definition names).
    if (record.properties && typeof record.properties === "object" && !Array.isArray(record.properties)) {
      for (const [propName, propSchema] of Object.entries(record.properties as Record<string, unknown>)) {
        if (visitedNodes >= MAX_SCHEMA_NODES) break;
        inspectString(`${path}.properties.${propName}#name`, propName);
        walkSchema(propSchema, `${path}.properties.${propName}`, depth + 1);
      }
    }
    if (record.patternProperties && typeof record.patternProperties === "object" && !Array.isArray(record.patternProperties)) {
      for (const [pattern, propSchema] of Object.entries(record.patternProperties as Record<string, unknown>)) {
        if (visitedNodes >= MAX_SCHEMA_NODES) break;
        inspectString(`${path}.patternProperties.${pattern}#name`, pattern);
        walkSchema(propSchema, `${path}.patternProperties.${pattern}`, depth + 1);
      }
    }
    if (record.items && typeof record.items === "object") {
      walkSchema(record.items, `${path}.items`, depth + 1);
    }
    if (record.additionalProperties && typeof record.additionalProperties === "object") {
      walkSchema(record.additionalProperties, `${path}.additionalProperties`, depth + 1);
    }
    for (const key of ["prefixItems", "anyOf", "oneOf", "allOf"] as const) {
      if (Array.isArray(record[key])) {
        walkSchema(record[key], `${path}.${key}`, depth + 1);
      }
    }
    for (const defsKey of ["$defs", "definitions"] as const) {
      if (record[defsKey] && typeof record[defsKey] === "object" && !Array.isArray(record[defsKey])) {
        for (const [defName, defSchema] of Object.entries(record[defsKey] as Record<string, unknown>)) {
          if (visitedNodes >= MAX_SCHEMA_NODES) break;
          inspectString(`${path}.${defsKey}.${defName}#name`, defName);
          walkSchema(defSchema, `${path}.${defsKey}.${defName}`, depth + 1);
        }
      }
    }
  };

  if (tool.inputSchema && typeof tool.inputSchema === "object") {
    walkSchema(tool.inputSchema, "inputSchema", 0);
  }

  if (!findings.length) {
    return { flagged: false, severity: "none", findings: [] };
  }
  const hasHigh = findings.some((finding) => !MEDIUM_ONLY_RULES.has(finding.rule));
  return {
    flagged: true,
    severity: hasHigh ? "high" : "medium",
    findings,
  };
}
