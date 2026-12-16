import { cardLinksOf, mailCardLink } from "@open-workspace/mail-contracts";

/*
 * Rich-text helpers for the Web Mail composer: clean HTML sanitization, plain-text <-> HTML conversion,
 * Drive card link embedding, and selection restoration when promoting a plain textarea to rich editing.
 */

const KEPT_TAGS = new Set([
  "a", "b", "blockquote", "br", "code", "del", "div", "em", "font", "h1", "h2", "h3", "h4", "h5", "h6",
  "hr", "i", "img", "li", "mark", "ol", "p", "pre", "s", "small", "span", "strike", "strong", "sub", "sup", "u", "ul",
]);
const DROPPED_TAGS = new Set([
  "script", "style", "noscript", "iframe", "frame", "frameset", "object", "embed", "applet", "template",
  "head", "title", "meta", "link", "base", "form", "input", "button", "select", "textarea", "option",
  "svg", "math", "audio", "video", "source", "track", "canvas", "dialog", "xml",
]);
const VOID_TAGS = new Set(["br", "hr", "img"]);
const DATA_IMAGE = /^data:image\/(png|gif|jpe?g|webp|bmp);base64,[a-z0-9+/=\s]+$/i;

const RICH_TAG_PATTERN = /<(?:b|strong|i|em|u|s|strike|del|a|ul|ol|li|blockquote|font|span|mark|code|pre|h[1-6]|hr|img|sub|sup|small)\b|\s(?:style|align)\s*=/i;

const SAFE_STYLE_PROPS = new Set([
  "color", "background-color", "font-weight", "font-style", "text-decoration", "text-align",
  "font-size", "font-family", "margin-left", "margin-right", "margin-inline-start", "padding-left",
  "padding-inline-start", "border-left", "border-inline-start",
]);

const ENTITY = /&(#x[0-9a-f]+|#[0-9]+|[a-z]+);?/gi;
const NAMED_ENTITIES: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: "\u00a0", colon: ":", tab: "\t", newline: "\n",
};

const TAG_RE = /<!--[\s\S]*?(?:-->|$)|<!\[CDATA\[[\s\S]*?(?:\]\]>|$)|<![^>]*>?|<\?[^>]*>?|<(\/?)([a-zA-Z][a-zA-Z0-9:-]*)((?:[^>"']|"[^"]*"|'[^']*')*)>/g;

export const TEXT_COLORS = [
  "#000000", "#434343", "#666666", "#999999", "#b7b7b7", "#cccccc", "#d9d9d9", "#ffffff",
  "#980000", "#ff0000", "#ff9900", "#f1c232", "#38761d", "#134f5c", "#1155cc", "#674ea7",
  "#cc0000", "#e69138", "#6aa84f", "#45818e", "#3c78d8", "#8e7cc3", "#a64d79", "#0b57d0",
] as const;

export const HIGHLIGHT_COLORS = [
  "#ffffff", "#f3f3f3", "#fce5cd", "#fff2cc", "#d9ead3", "#d0e0e3", "#cfe2f3", "#d9d2e9",
  "#f4cccc", "#f9cb9c", "#ffe599", "#b6d7a8", "#a2c4c9", "#9fc5e8", "#b4a7d6", "#ead1dc",
] as const;

export const COMPOSER_EMOJIS = [
  "😀", "😊", "😄", "😉", "😍", "🤔", "😅", "🙏",
  "👍", "👎", "👏", "🙌", "🤝", "💪", "🎉", "🥳",
  "✨", "🔥", "❤️", "⭐", "✅", "❌", "⚠️", "💡",
  "📌", "📎", "📅", "📝", "🚀", "🎯", "📈", "💬",
] as const;

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function decodeEntities(value: string): string {
  return value.replace(ENTITY, (whole, name: string) => {
    if (name[0] === "#") {
      const code = name[1].toLowerCase() === "x"
        ? Number.parseInt(name.slice(2), 16)
        : Number.parseInt(name.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
    }
    return NAMED_ENTITIES[name.toLowerCase()] ?? whole;
  });
}

/** Validates and normalizes an author-entered link URL; allows only http:, https:, and mailto:. */
export function safeHref(raw: string): string | undefined {
  // eslint-disable-next-line no-control-regex
  const cleaned = decodeEntities(raw).replace(/[\u0000-\u001f\u007f-\u009f]/g, "").trim();
  if (!cleaned) return undefined;
  if (/^mailto:/i.test(cleaned)) {
    return /^mailto:[^\s<>"]+$/i.test(cleaned) ? cleaned : undefined;
  }
  let candidate = cleaned;
  if (!/^[a-z][a-z0-9+.-]*:/i.test(candidate)) {
    if (/\s/.test(candidate) || !candidate.includes(".")) return undefined;
    candidate = `https://${candidate}`;
  }
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
    return parsed.href;
  } catch {
    return undefined;
  }
}

function cleanInlineStyle(raw: string): string {
  const decoded = decodeEntities(raw).replace(/\/\*[\s\S]*?\*\//g, "");
  if (/[<>]|url\s*\(|expression\s*\(|javascript:|@import/i.test(decoded)) return "";
  const kept: string[] = [];
  for (const part of decoded.split(";")) {
    const colon = part.indexOf(":");
    if (colon < 0) continue;
    const prop = part.slice(0, colon).trim().toLowerCase();
    const val = part.slice(colon + 1).trim();
    if (!SAFE_STYLE_PROPS.has(prop) || !val) continue;
    kept.push(`${prop}: ${val}`);
  }
  return kept.join("; ");
}

function parseAttributes(raw: string): Map<string, string> {
  const found = new Map<string, string>();
  for (const match of raw.matchAll(/([^\s"'>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g)) {
    const name = match[1].toLowerCase();
    if (!found.has(name)) found.set(name, match[2] ?? match[3] ?? match[4] ?? "");
  }
  return found;
}

/** Sanitizes HTML authored or pasted in the composer before keeping it in state or sending it. */
export function sanitizeComposerHtml(source: string): string {
  const out: string[] = [];
  const open: string[] = [];
  let at = 0;
  TAG_RE.lastIndex = 0;
  for (let match = TAG_RE.exec(source); match; match = TAG_RE.exec(source)) {
    const textChunk = source.slice(at, match.index);
    if (textChunk) out.push(textChunk.replace(/</g, "&lt;").replace(/>/g, "&gt;"));
    at = TAG_RE.lastIndex;
    const [, closing, rawName, rest] = match;
    if (!rawName) continue;
    const name = rawName.toLowerCase();
    if (closing) {
      if (!KEPT_TAGS.has(name) || VOID_TAGS.has(name)) continue;
      const index = open.lastIndexOf(name);
      if (index < 0) continue;
      while (open.length > index) out.push(`</${open.pop()}>`);
      continue;
    }
    if (DROPPED_TAGS.has(name)) {
      if (!/\/\s*$/.test(rest)) {
        const end = new RegExp(`</${name}\\s*>`, "i");
        const found = end.exec(source.slice(at));
        if (found) {
          at += found.index + found[0].length;
          TAG_RE.lastIndex = at;
        }
      }
      continue;
    }
    if (!KEPT_TAGS.has(name)) continue;
    const attrs = parseAttributes(rest);
    const keptAttrs: string[] = [];
    if (attrs.has("style")) {
      const style = cleanInlineStyle(attrs.get("style")!);
      if (style) keptAttrs.push(`style="${escapeHtml(style)}"`);
    }
    if (name === "a") {
      const href = attrs.has("href") ? safeHref(attrs.get("href")!) : undefined;
      if (href) keptAttrs.push(`href="${escapeHtml(href)}"`, `target="_blank"`, `rel="noopener noreferrer"`);
    } else if (name === "font") {
      for (const attr of ["color", "size", "face"]) {
        const val = attrs.get(attr)?.trim();
        if (val) keptAttrs.push(`${attr}="${escapeHtml(decodeEntities(val))}"`);
      }
    } else if (name === "img") {
      const src = decodeEntities(attrs.get("src") ?? "").trim();
      if (!DATA_IMAGE.test(src)) continue;
      keptAttrs.push(`src="${escapeHtml(src.replace(/\s+/g, ""))}"`);
      for (const attr of ["alt", "width", "height"]) {
        const val = attrs.get(attr)?.trim();
        if (val) keptAttrs.push(`${attr}="${escapeHtml(decodeEntities(val))}"`);
      }
    } else if (name === "ol") {
      for (const attr of ["start", "type"]) {
        const val = attrs.get(attr)?.trim();
        if (val) keptAttrs.push(`${attr}="${escapeHtml(decodeEntities(val))}"`);
      }
    } else if (name === "div" || name === "p" || name === "blockquote" || name === "li" || /^h[1-6]$/.test(name)) {
      const align = attrs.get("align")?.trim().toLowerCase();
      if (align && ["left", "center", "right", "justify"].includes(align)) keptAttrs.push(`align="${align}"`);
      const dir = attrs.get("dir")?.trim().toLowerCase();
      if (dir && ["ltr", "rtl", "auto"].includes(dir)) keptAttrs.push(`dir="${dir}"`);
    }
    out.push(`<${name}${keptAttrs.length ? ` ${keptAttrs.join(" ")}` : ""}>`);
    if (!VOID_TAGS.has(name) && !/\/\s*$/.test(rest)) open.push(name);
  }
  const trailing = source.slice(at);
  if (trailing) out.push(trailing.replace(/</g, "&lt;").replace(/>/g, "&gt;"));
  while (open.length) out.push(`</${open.pop()}>`);
  return out.join("").trim();
}

/** Whether the HTML string contains formatting beyond plain lines/breaks. */
export function hasRichFormatting(html: string | undefined): boolean {
  return Boolean(html && RICH_TAG_PATTERN.test(html));
}

/** Converts plain text into line-wrapped HTML suitable for contentEditable and HTML email parts. */
export function plainTextToHtml(text: string): string {
  if (!text) return "";
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  return lines.map((line) => {
    if (!line) return "<div><br></div>";
    const preserved = escapeHtml(line)
      .replace(/^ /, "&nbsp;")
      .replace(/ $/, "&nbsp;")
      .replace(/ {2,}/g, (spaces) => ` ${"&nbsp;".repeat(spaces.length - 1)}`);
    return `<div>${preserved}</div>`;
  }).join("");
}

const BLOCK_TAGS = new Set(["div", "p", "li", "blockquote", "h1", "h2", "h3", "h4", "h5", "h6", "pre", "tr"]);

/** Extracts readable plain text from sanitized composer HTML without requiring a browser DOM. */
export function htmlToPlainText(html: string): string {
  if (!html) return "";
  const cleaned = html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, "")
    .replace(/<!--[\s\S]*?-->/g, "");

  interface ListFrame { ordered: boolean; count: number }
  const lists: ListFrame[] = [];
  const lines: string[] = [];
  let current = "";
  let inBlock = false;
  let blockHadContent = false;
  let blockTrailingBr = false;

  const flushLine = () => {
    lines.push(current);
    current = "";
    blockHadContent = false;
    blockTrailingBr = false;
  };

  TAG_RE.lastIndex = 0;
  let at = 0;
  for (let match = TAG_RE.exec(cleaned); match; match = TAG_RE.exec(cleaned)) {
    const rawText = cleaned.slice(at, match.index);
    at = TAG_RE.lastIndex;
    if (rawText) {
      const text = decodeEntities(rawText).replace(/\u00a0/g, " ");
      if (blockTrailingBr) {
        flushLine();
        blockTrailingBr = false;
      }
      current += text;
      if (text.length > 0) blockHadContent = true;
    }
    const [, closing, rawName] = match;
    if (!rawName) continue;
    const name = rawName.toLowerCase();
    if (name === "ul" || name === "ol") {
      if (!closing) {
        if (current) flushLine();
        lists.push({ ordered: name === "ol", count: 0 });
      } else {
        if (inBlock) { flushLine(); inBlock = false; }
        lists.pop();
      }
      continue;
    }
    if (name === "hr") {
      if (current || inBlock) flushLine();
      lines.push("---");
      inBlock = false;
      continue;
    }
    if (name === "br") {
      if (inBlock && !blockHadContent && !blockTrailingBr) {
        // Placeholder <br> inside an empty <div><br></div>: keep as one blank line.
        blockTrailingBr = true;
      } else if (inBlock && blockHadContent && !blockTrailingBr) {
        // Might be trailing <br> before </div>, or an internal line break if more text follows.
        blockTrailingBr = true;
      } else {
        flushLine();
      }
      continue;
    }
    if (BLOCK_TAGS.has(name)) {
      if (!closing) {
        if (inBlock || current) flushLine();
        inBlock = true;
        blockHadContent = false;
        blockTrailingBr = false;
        if (name === "li") {
          const top = lists.at(-1);
          if (top?.ordered) {
            top.count += 1;
            current = `${top.count}. `;
          } else {
            current = "- ";
          }
          blockHadContent = true;
        }
      } else {
        if (inBlock) {
          flushLine();
          inBlock = false;
        }
      }
    }
  }
  const tail = cleaned.slice(at);
  if (tail) {
    const text = decodeEntities(tail).replace(/\u00a0/g, " ");
    if (blockTrailingBr) flushLine();
    current += text;
  }
  if (current || (!lines.length && blockTrailingBr)) {
    lines.push(current);
  }
  return lines.join("\n");
}

/** Builds a safe inline raster image tag for insertion into the rich composer. */
export function inlineImageHtml(src: string, alt: string): string {
  return `<img src="${escapeHtml(src)}" alt="${escapeHtml(alt)}">`;
}

/** Appends Drive card links to the end of outgoing HTML in the same order as plain text. */
export function appendCardLinksHtml(
  html: string,
  cards: { file: string; name: string }[] | undefined,
  origin: string,
): string {
  if (!cards?.length) return html;
  const links = cards.map((card) => {
    const name = card.name.replace(/[\r\n]+/g, " ");
    const href = mailCardLink(origin, card.file);
    return `<p><a href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">${escapeHtml(name)}</a></p>`;
  });
  return `${html}${links.join("")}`;
}

/** Strips trailing Drive card link paragraphs appended by `appendCardLinksHtml` when reopening a draft. */
export function stripTrailingCardLinksHtml(
  html: string,
  origin: string,
): { html: string; cards: { file: string; name: string }[] } {
  let body = html.trim();
  const cards: { file: string; name: string }[] = [];
  const trailingCard = /<(p|div)><a\b([^>]*)>((?:(?!<\/a>|<\/(?:p|div)>)[\s\S])*)<\/a><\/\1>$/i;
  while (true) {
    const match = trailingCard.exec(body);
    if (!match) break;
    const attrs = parseAttributes(match[2]);
    const href = decodeEntities(attrs.get("href") ?? "").trim();
    const [card] = cardLinksOf(href, origin);
    if (!card || href !== mailCardLink(origin, card.file)) break;
    const name = decodeEntities(match[3].replace(/<[^>]+>/g, "")).trim();
    if (!name) break;
    cards.push({ name, file: card.file });
    body = body.slice(0, match.index).trimEnd();
  }
  return { html: body, cards: cards.reverse() };
}

/** Restores a UTF-16 plain-text selection range inside a newly promoted line-wrapped contentEditable root. */
export function restoreTextSelection(root: HTMLElement, start: number, end: number): void {
  const selection = root.ownerDocument.defaultView?.getSelection();
  if (!selection) return;
  const pointAt = (target: number): { node: Node; offset: number } => {
    const children = Array.from(root.childNodes);
    if (!children.length) return { node: root, offset: 0 };
    let cursor = 0;
    for (let index = 0; index < children.length; index++) {
      const child = children[index];
      const text = child.textContent ?? "";
      if (target <= cursor + text.length) {
        if (child.nodeType === 3) {
          return { node: child, offset: Math.max(0, target - cursor) };
        }
        if (child.firstChild?.nodeType === 3) {
          return { node: child.firstChild, offset: Math.max(0, target - cursor) };
        }
        return { node: child, offset: 0 };
      }
      cursor += text.length + 1;
    }
    const last = children[children.length - 1];
    if (last.firstChild?.nodeType === 3) {
      return { node: last.firstChild, offset: (last.firstChild.textContent ?? "").length };
    }
    return { node: last, offset: last.childNodes.length };
  };
  const from = pointAt(Math.max(0, start));
  const to = pointAt(Math.max(start, end));
  const range = root.ownerDocument.createRange();
  range.setStart(from.node, from.offset);
  range.setEnd(to.node, to.offset);
  selection.removeAllRanges();
  selection.addRange(range);
}
