import type { JsonSchema } from "@open-workspace/core/capability";
import { mentionRefSchema, type MentionRef } from "@open-workspace/core/mention";

/*
 * A message's text and how it is shown (CHAT-010, CHAT-015). The text is kept as people type it, with the marks of
 * Google Chat's formatting: *bold*, _italic_, ~strikethrough~, `code`, a block of code between ``` lines, lines
 * starting "- " or "1. " as lists, and web addresses as links. Paired BBCode tags can explicitly format part of a word.
 * It is shown from this fixed set and never as HTML from
 * the sender: `blocks` turns it into a tree a page draws with its own elements. A mention is a reference
 * by id with the place of its text in the message, never the text alone (CHAT-011).
 */

/** A mention: who, and which part of the text names them, in UTF-16 code units as JavaScript counts. */
export interface Mention { ref: MentionRef; start: number; length: number }

export const mentionSchema = {
  type: "object", required: ["ref", "start", "length"], additionalProperties: false,
  properties: { ref: mentionRefSchema, start: { type: "integer", minimum: 0 }, length: { type: "integer", minimum: 1 } },
} satisfies JsonSchema;

// Single-character keys keep each draft style a set of marks. Only these named colors can be serialized.
export const textColors = { K: "black", R: "red", B: "blue", G: "green", Y: "yellow", S: "grey" } as const;
export type ColorMark = keyof typeof textColors;
export function isColorMark(mark: string): mark is ColorMark {
  return Object.hasOwn(textColors, mark);
}

export type Inline =
  | { type: "text"; text: string }
  | { type: "bold" | "italic" | "strike" | "underline"; children: Inline[] }
  | { type: "color"; mark: ColorMark; children: Inline[] }
  | { type: "code"; text: string }
  | { type: "link"; href: string; text: string; source?: string }
  | { type: "mention"; ref: MentionRef; text: string }
  | { type: "everyone"; text: string };

export type Block =
  | { type: "paragraph"; quote?: string; children: Inline[] }
  | { type: "code"; text: string }
  | { type: "list"; ordered: boolean; items: Inline[][] };

/** The text that names everyone in a conversation. */
export const EVERYONE = "@all";

/** The longest message, in characters: Google Chat's limit is 4,096 (support.google.com/chat/answer/7651360). */
export const MESSAGE_LIMIT = 4096;

const LINK = /\bhttps?:\/\/[^\s<>"'`]+[^\s<>"'`.,;:!?)\]}]/g;

/** The same Markdown destinations recognized by the link preview. Keep labels on a single line. */
export function namedLinks(text: string) {
  return text.matchAll(/\[([^\[\]\n]+)\]\((https?:\/\/[^\s()<>"`]+)\)/gi);
}

/** The marks that wrap a span, and what each makes. */
const marks: Record<string, "bold" | "italic" | "strike"> = { "*": "bold", _: "italic", "~": "strike" };

const openingBoundary = (char: string | undefined) => char === undefined || /[\s([{"']/.test(char);
const closingBoundary = (char: string | undefined) => char === undefined || /[\s.,;:!?)\]}"']/.test(char);

/** BBCode's fixed inline tags distinguish an explicitly formatted span within a word from ordinary punctuation. */
function colorTag(mark: ColorMark) {
  return { open: `[color=${textColors[mark]}]`, close: "[/color]" };
}

export const inlineTags = {
  U: { open: "[u]", close: "[/u]" },
  K: colorTag("K"), R: colorTag("R"), B: colorTag("B"), G: colorTag("G"), Y: colorTag("Y"), S: colorTag("S"),
  "*": { open: "[b]", close: "[/b]" }, _: { open: "[i]", close: "[/i]" },
  "~": { open: "[s]", close: "[/s]" }, "`": { open: "[code]", close: "[/code]" },
} as const;
export type InlineMark = keyof typeof inlineTags;
const tags = Object.entries(inlineTags);

export function inlineDelimiters(text: string, start: number, end: number, mark: InlineMark): { open: string; close: string } {
  if (mark === "U" || isColorMark(mark)) return inlineTags[mark];
  return openingBoundary(text[start - 1]) && closingBoundary(text[end])
    ? { open: mark, close: mark } : inlineTags[mark];
}

export function hasInlineTag(text: string, at: number, tag: string) {
  if (at < 0 || !text.startsWith(tag, at)) return false;
  let slashes = 0;
  while (at > 0 && text[--at] === "\\") slashes++;
  return slashes % 2 === 0;
}

/** Parses one line or a run of lines without blocks, given which parts are mentions. */
function inline(text: string, offset: number, mentions: Mention[], everyone: boolean): Inline[] {
  // Mentions, the everyone mention and links are cut out first: their text is not read for marks.
  type Piece = { start: number; end: number; node: Inline };
  const pieces: Piece[] = [];
  for (const mention of mentions) {
    const start = mention.start - offset;
    const end = start + mention.length;
    if (start >= 0 && end > start && end <= text.length) pieces.push({ start, end, node: { type: "mention", ref: mention.ref, text: text.slice(start, end) } });
  }
  if (everyone) {
    for (let at = text.indexOf(EVERYONE); at >= 0; at = text.indexOf(EVERYONE, at + EVERYONE.length)) {
      pieces.push({ start: at, end: at + EVERYONE.length, node: { type: "everyone", text: EVERYONE } });
    }
  }
  for (const match of namedLinks(text)) {
    const [source, label, href] = match;
    const start = match.index;
    if (URL.canParse(href)) pieces.push({ start, end: start + source.length, node: { type: "link", href, text: label, source } });
  }
  for (const found of text.matchAll(LINK)) {
    const start = found.index!;
    pieces.push({ start, end: start + found[0].length, node: { type: "link", href: found[0], text: found[0] } });
  }
  pieces.sort((left, right) => left.start - right.start);
  const kept = new Map<number, Piece>();
  let end = 0;
  for (const piece of pieces) {
    if (piece.start < end) continue;
    kept.set(piece.start, piece);
    end = piece.end;
  }
  return marked(text, kept, 0, text.length);
}

/** Applies the marks to plain text: code first, whose content is literal, then the others, which may nest. */
function marked(text: string, pieces: Map<number, { end: number; node: Inline }>, start: number, end: number): Inline[] {
  const out: Inline[] = [];
  let plain = "";
  const flush = () => { if (plain) out.push({ type: "text", text: plain }); plain = ""; };
  for (let at = start; at < end;) {
    const piece = pieces.get(at);
    if (piece) {
      flush();
      if (piece.node.type === "link" && !piece.node.source && piece.end > end) {
        const href = text.slice(at, end);
        out.push({ type: "link", href, text: href });
      } else out.push(piece.node);
      at = piece.end;
      continue;
    }
    const tag = text[at] === "[" ? tags.find(([, tag]) => hasInlineTag(text, at, tag.open)) : undefined;
    const char = tag?.[0] ?? text[at];
    const body = at + (tag?.[1].open.length ?? 1);
    // A mark opens at a word's start and closes at a word's end, as in Google Chat: "2*3*4" stays as it is.
    const opens = (tag || char === "`" || char in marks) && (tag || at === start || openingBoundary(text[at - 1])) && body < end && !/\s/.test(text[body]);
    if (opens) {
      let close = body;
      for (; close < end; close++) {
        const inside = pieces.get(close);
        if (inside && char !== "`") {
          const last = Math.min(inside.end, end) - 1;
          if (inside.node.type === "link" && inside.node.source) { close = last; continue; }
          // A URL may contain ordinary marks. A closing tag can also end the link.
          const delimiter = tag && inside.node.type === "link" ? text.indexOf(tag[1].close, close) : -1;
          close = delimiter >= 0 && delimiter <= last ? delimiter : last;
          if (inside.node.type !== "link") continue;
        }
        const closes = tag
          ? close + tag[1].close.length <= end && hasInlineTag(text, close, tag[1].close)
          : text[close] === char && (close + 1 === end || closingBoundary(text[close + 1]));
        if (closes && !/\s/.test(text[close - 1])) break;
      }
      if (close < end && close > body) {
        flush();
        if (char === "`") out.push({ type: "code", text: text.slice(body, close) });
        else {
          const children = marked(text, pieces, body, close);
          if (isColorMark(char)) out.push({ type: "color", mark: char, children });
          else out.push({ type: char === "U" ? "underline" : marks[char], children });
        }
        at = close + (tag?.[1].close.length ?? 1);
        continue;
      }
    }
    plain += text[at];
    at++;
  }
  flush();
  return out;
}

/** The blocks of a message: code blocks, lists and paragraphs, each with its inline parts. */
export function blocks(text: string, mentions: Mention[] = [], everyone = false): Block[] {
  const out: Block[] = [];
  const lines = text.split("\n");
  let offset = 0;
  let paragraph: { start: number; lines: string[] } | undefined;
  let list: { ordered: boolean; items: Inline[][] } | undefined;
  const endParagraph = () => {
    if (paragraph) out.push({ type: "paragraph", children: inline(paragraph.lines.join("\n"), paragraph.start, mentions, everyone) });
    paragraph = undefined;
  };
  const endList = () => {
    if (list) out.push({ type: "list", ...list });
    list = undefined;
  };
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    if (line.trim() === "```") {
      // A block of code runs to the next fence, or to the end.
      endParagraph();
      endList();
      const body: string[] = [];
      let end = index + 1;
      for (; end < lines.length && lines[end].trim() !== "```"; end++) body.push(lines[end]);
      out.push({ type: "code", text: body.join("\n") });
      for (let skipped = index; skipped <= Math.min(end, lines.length - 1); skipped++) offset += lines[skipped].length + 1;
      index = end;
      continue;
    }
    const quote = /^> ?/.exec(line)?.[0];
    if (quote) {
      endParagraph();
      endList();
      out.push({ type: "paragraph", quote, children: inline(line.slice(quote.length), offset + quote.length, mentions, everyone) });
      offset += line.length + 1;
      continue;
    }
    const item = /^(\s*)([-*•]|\d+[.)])\s+/.exec(line);
    if (item) {
      endParagraph();
      const ordered = /\d/.test(item[2]);
      if (list && list.ordered !== ordered) endList();
      list ??= { ordered, items: [] };
      list.items.push(inline(line.slice(item[0].length), offset + item[0].length, mentions, everyone));
    } else {
      endList();
      if (paragraph) paragraph.lines.push(line);
      else paragraph = { start: offset, lines: [line] };
    }
    offset += line.length + 1;
  }
  endParagraph();
  endList();
  return out;
}

function inlineText(nodes: Inline[]): string {
  return nodes.map((node) => "children" in node ? inlineText(node.children) : node.text).join("");
}

/** The text without its marks, on one line: for a conversation's last message in a list, or a notification. */
export function snippet(text: string, length = 140): string {
  const source = tags.some(([, tag]) => text.includes(tag.open)) ? inlineText(inline(text, 0, [], false)) : text;
  const plain = source.replace(/```/g, "").replace(/(^|\s)[*_~`](\S(?:.*?\S)?)[*_~`](?=\s|$|[.,;:!?])/g, "$1$2").replace(/\s+/g, " ").trim();
  return plain.length > length ? `${plain.slice(0, length - 1)}…` : plain;
}

/**
 * Where each picked person's name is in the text, in order of appearance: what is sent as the message's mentions.
 * A name deleted from the text is no mention; a name typed twice is mentioned where it was picked.
 */
export function mentionsIn(text: string, picked: { ref: MentionRef; name: string }[]): Mention[] {
  const out: Mention[] = [];
  const taken: [number, number][] = [];
  // Reserve the complete name first when another pick is its prefix (for example, "Ada" and "Ada Lee").
  // Stable sorting keeps the selection order for different users who share the same display name.
  const byLength = [...picked].sort((left, right) => right.name.length - left.name.length);
  for (const { ref, name } of byLength) {
    const needle = `@${name}`;
    for (let at = text.indexOf(needle); at >= 0; at = text.indexOf(needle, at + 1)) {
      const end = at + needle.length;
      // An unpicked, longer word such as "@Adam" must not notify a picked "@Ada".
      if (/^[\p{L}\p{M}\p{N}\p{Pc}]/u.test(text.slice(end))) continue;
      if (taken.some(([start, stop]) => at < stop && end > start)) continue;
      taken.push([at, end]);
      out.push({ ref, start: at, length: needle.length });
      break;
    }
  }
  return out.sort((left, right) => left.start - right.start);
}

/** Checks that mentions fit the text they are said to be in. */
export const mentionsFit = (text: string, mentions: Mention[]) =>
  mentions.every((mention) => Number.isInteger(mention.start) && Number.isInteger(mention.length) && mention.start >= 0 && mention.length > 0
    && mention.start + mention.length <= text.length);

function inlineHasLink(nodes: readonly Inline[]): boolean {
  for (const node of nodes) {
    if (node.type === "link") return true;
    if ("children" in node && inlineHasLink(node.children)) return true;
  }
  return false;
}

/**
 * Whether the message text contains at least one parsed HTTP/HTTPS link outside code blocks, inline code and mentions
 * (CHAT-070, CHAT-153). Reuses the canonical `blocks()` parser so search classification matches rendering exactly.
 */
export function hasLinks(text: string, mentions: Mention[] = [], everyone = false): boolean {
  if (!text || (!text.includes("http://") && !text.includes("https://"))) return false;
  for (const block of blocks(text, mentions, everyone)) {
    if (block.type === "paragraph" && inlineHasLink(block.children)) return true;
    if (block.type === "list" && block.items.some(inlineHasLink)) return true;
  }
  return false;
}
