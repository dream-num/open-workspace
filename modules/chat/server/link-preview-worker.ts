import { parentPort, workerData } from "node:worker_threads";

/*
 * Isolated HTML <head> metadata parser for outside link previews (LK4; CHAT-131).
 * Runs inside a worker_threads Worker with strict heap and time limits so hostile or
 * deeply malformed HTML never blocks or destabilizes the API server.
 */

export interface ParsedLinkHead {
  body?: string;
  title?: string;
  description?: string;
  siteName?: string;
  imageUrl?: string;
  faviconUrl?: string;
}

export type WorkerAnswer =
  | { ok: true; head: ParsedLinkHead }
  | { ok: false; reason: string };

const MAX_HTML_CHARS = 512 * 1024;
const MAX_HEAD_SCAN_CHARS = 128 * 1024;
const MAX_TITLE_LEN = 300;
const MAX_DESCRIPTION_LEN = 600;
const MAX_SITE_NAME_LEN = 120;
const MAX_URL_LEN = 2048;

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: "\"",
  apos: "'",
  nbsp: " ",
  mdash: "\u2014",
  ndash: "\u2013",
  hellip: "\u2026",
  copy: "\u00a9",
  reg: "\u00ae",
  trade: "\u2122",
  lsquo: "\u2018",
  rsquo: "\u2019",
  ldquo: "\u201c",
  rdquo: "\u201d",
  middot: "\u00b7",
};

function decodeEntities(raw: string): string {
  return raw.replace(/&(#x[0-9a-fA-F]{1,6}|#\d{1,7}|[a-zA-Z]{2,12});/g, (full, entity: string) => {
    if (entity.startsWith("#x") || entity.startsWith("#X")) {
      const code = Number.parseInt(entity.slice(2), 16);
      if (Number.isFinite(code) && code >= 0x20 && code <= 0x10ffff) {
        try { return String.fromCodePoint(code); } catch { return full; }
      }
      return "";
    }
    if (entity.startsWith("#")) {
      const code = Number.parseInt(entity.slice(1), 10);
      if (Number.isFinite(code) && code >= 0x20 && code <= 0x10ffff) {
        try { return String.fromCodePoint(code); } catch { return full; }
      }
      return "";
    }
    return NAMED_ENTITIES[entity.toLowerCase()] ?? full;
  });
}

function cleanText(raw: string | undefined, maxLen: number): string | undefined {
  if (!raw) return undefined;
  const decoded = decodeEntities(raw)
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!decoded) return undefined;
  return decoded.length > maxLen ? `${decoded.slice(0, maxLen - 1).trimEnd()}\u2026` : decoded;
}

function resolveHttpsUrl(raw: string | undefined, baseUrl: string): string | undefined {
  if (!raw) return undefined;
  const cleaned = decodeEntities(raw).trim();
  if (!cleaned || cleaned.length > MAX_URL_LEN || /[\u0000-\u001f\u007f]/.test(cleaned)) return undefined;
  try {
    const resolved = new URL(cleaned, baseUrl);
    if (resolved.protocol !== "https:" || resolved.username || resolved.password) return undefined;
    if (resolved.href.length > MAX_URL_LEN) return undefined;
    return resolved.href;
  } catch {
    return undefined;
  }
}

/** Slices out the <head> region (or prefix before <body>) in linear time without backtracking regexes. */
function extractHeadSlice(html: string): string {
  const limited = html.length > MAX_HTML_CHARS ? html.slice(0, MAX_HTML_CHARS) : html;
  const lower = limited.toLowerCase();
  const headOpen = lower.indexOf("<head");
  const headClose = lower.indexOf("</head>");
  if (headOpen >= 0) {
    const start = lower.indexOf(">", headOpen);
    if (start >= 0) {
      const end = headClose > start ? headClose : Math.min(limited.length, start + 1 + MAX_HEAD_SCAN_CHARS);
      return limited.slice(start + 1, end);
    }
  }
  const bodyOpen = lower.indexOf("<body");
  const end = headClose >= 0 ? headClose : bodyOpen >= 0 ? bodyOpen : Math.min(limited.length, MAX_HEAD_SCAN_CHARS);
  return limited.slice(0, end);
}

/** Linear-time attribute scanner for a single HTML start tag body (between tag name and '>'). */
function parseAttributes(raw: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const len = raw.length;
  let i = 0;
  while (i < len) {
    while (i < len && /\s|\//.test(raw[i]!)) i++;
    if (i >= len) break;
    const nameStart = i;
    while (i < len && !/[\s=/>]/.test(raw[i]!)) i++;
    const name = raw.slice(nameStart, i).toLowerCase();
    if (!name) { i++; continue; }
    while (i < len && /\s/.test(raw[i]!)) i++;
    if (i >= len || raw[i] !== "=") {
      attrs[name] = "";
      continue;
    }
    i++; // skip '='
    while (i < len && /\s/.test(raw[i]!)) i++;
    if (i >= len) { attrs[name] = ""; break; }
    let value = "";
    const quote = raw[i];
    if (quote === "\"" || quote === "'") {
      i++;
      const valStart = i;
      while (i < len && raw[i] !== quote) i++;
      value = raw.slice(valStart, i);
      if (i < len && raw[i] === quote) i++;
    } else {
      const valStart = i;
      while (i < len && !/[\s>]/.test(raw[i]!)) i++;
      value = raw.slice(valStart, i);
    }
    if (!(name in attrs)) attrs[name] = value;
  }
  return attrs;
}

/** Parses HTML <head> metadata in linear time, preferring Open Graph, then Twitter Card, then <title>. */
export function parseLinkPreviewHtml(html: string, baseUrl: string): ParsedLinkHead {
  const slice = extractHeadSlice(html);
  const lower = slice.toLowerCase();
  const len = slice.length;

  const og = new Map<string, string>();
  const twitter = new Map<string, string>();
  const metaName = new Map<string, string>();
  let docTitle: string | undefined;
  let favicon: string | undefined;
  let appleTouchIcon: string | undefined;

  let i = 0;
  while (i < len) {
    const lt = slice.indexOf("<", i);
    if (lt < 0) break;

    // Skip HTML comments <!-- ... -->
    if (slice.startsWith("<!--", lt)) {
      const close = slice.indexOf("-->", lt + 4);
      i = close < 0 ? len : close + 3;
      continue;
    }

    // Read tag name
    let pos = lt + 1;
    while (pos < len && /\s/.test(slice[pos]!)) pos++;
    if (pos >= len || slice[pos] === "!" || slice[pos] === "/") {
      const gt = slice.indexOf(">", pos);
      i = gt < 0 ? len : gt + 1;
      continue;
    }
    const nameStart = pos;
    while (pos < len && /[a-zA-Z0-9:-]/.test(slice[pos]!)) pos++;
    const tag = lower.slice(nameStart, pos);

    // Find end of start tag, respecting quoted attribute values
    let tagEnd = pos;
    let inQuote: string | undefined;
    while (tagEnd < len) {
      const ch = slice[tagEnd];
      if (inQuote) {
        if (ch === inQuote) inQuote = undefined;
      } else if (ch === "\"" || ch === "'") {
        inQuote = ch;
      } else if (ch === ">") {
        break;
      }
      tagEnd++;
    }
    if (tagEnd >= len) break;

    // Skip <script> and <style> contents completely
    if (tag === "script" || tag === "style" || tag === "noscript") {
      const closer = lower.indexOf(`</${tag}`, tagEnd + 1);
      if (closer < 0) { i = len; break; }
      const closerEnd = slice.indexOf(">", closer + tag.length + 2);
      i = closerEnd < 0 ? len : closerEnd + 1;
      continue;
    }

    if (tag === "title" && docTitle === undefined) {
      const closeTitle = lower.indexOf("</title", tagEnd + 1);
      if (closeTitle > tagEnd) {
        docTitle = cleanText(slice.slice(tagEnd + 1, closeTitle), MAX_TITLE_LEN);
        const closeEnd = slice.indexOf(">", closeTitle + 7);
        i = closeEnd < 0 ? len : closeEnd + 1;
        continue;
      }
    } else if (tag === "meta") {
      const attrs = parseAttributes(slice.slice(pos, tagEnd));
      const content = attrs.content?.trim();
      if (content) {
        const prop = attrs.property?.trim().toLowerCase();
        const name = attrs.name?.trim().toLowerCase();
        if (prop?.startsWith("og:") && !og.has(prop)) og.set(prop, content);
        if (name?.startsWith("og:") && !og.has(name)) og.set(name, content);
        if (name?.startsWith("twitter:") && !twitter.has(name)) twitter.set(name, content);
        if (prop?.startsWith("twitter:") && !twitter.has(prop)) twitter.set(prop, content);
        if (name && !metaName.has(name)) metaName.set(name, content);
      }
    } else if (tag === "link") {
      const attrs = parseAttributes(slice.slice(pos, tagEnd));
      const relTokens = (attrs.rel ?? "").toLowerCase().split(/\s+/).filter(Boolean);
      const href = attrs.href;
      if (href) {
        if (!favicon && relTokens.includes("icon")) {
          favicon = resolveHttpsUrl(href, baseUrl);
        } else if (!appleTouchIcon && relTokens.includes("apple-touch-icon")) {
          appleTouchIcon = resolveHttpsUrl(href, baseUrl);
        }
      }
    }

    i = tagEnd + 1;
  }

  let fallbackSiteName: string | undefined;
  try {
    fallbackSiteName = new URL(baseUrl).hostname.replace(/^www\./i, "");
  } catch {
    fallbackSiteName = undefined;
  }

  const title = cleanText(og.get("og:title"), MAX_TITLE_LEN)
    ?? cleanText(twitter.get("twitter:title"), MAX_TITLE_LEN)
    ?? docTitle;
  const description = cleanText(og.get("og:description"), MAX_DESCRIPTION_LEN)
    ?? cleanText(twitter.get("twitter:description"), MAX_DESCRIPTION_LEN)
    ?? cleanText(metaName.get("description"), MAX_DESCRIPTION_LEN);
  const siteName = cleanText(og.get("og:site_name"), MAX_SITE_NAME_LEN)
    ?? cleanText(fallbackSiteName, MAX_SITE_NAME_LEN);
  const imageUrl = resolveHttpsUrl(og.get("og:image:secure_url"), baseUrl)
    ?? resolveHttpsUrl(og.get("og:image"), baseUrl)
    ?? resolveHttpsUrl(twitter.get("twitter:image"), baseUrl)
    ?? resolveHttpsUrl(twitter.get("twitter:image:src"), baseUrl);
  const faviconUrl = favicon ?? appleTouchIcon;

  return {
    ...(title ? { title } : {}),
    ...(description ? { description } : {}),
    ...(siteName ? { siteName } : {}),
    ...(imageUrl ? { imageUrl } : {}),
    ...(faviconUrl ? { faviconUrl } : {}),
  };
}

/** Read visible article text only. This worker never executes scripts or requests linked resources. */
export function pageBody(html: string): string {
  const hidden = new Set(["head", "title", "style", "script", "template", "noscript", "svg", "iframe", "form", "nav", "footer", "aside"]);
  const voidTags = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track", "wbr"]);
  const all: string[] = [], main: string[] = [];
  const stack: { tag: string; skip: boolean; main: boolean }[] = [];
  const tokens = /<!--[\s\S]*?-->|<(?=[a-z!/?])(?:"[^"]*"|'[^']*'|[^<>"'])*>|[^<]+|</gi;
  for (let match = tokens.exec(html); match; match = tokens.exec(html)) {
    const token = match[0];
    const parent = stack.at(-1);
    if (token === "<" || !token.startsWith("<")) {
      if (!parent?.skip) {
        all.push(token);
        if (parent?.main) main.push(token);
      }
      continue;
    }
    const start = /^<(\/?)([\w:-]+)/.exec(token);
    if (!start) continue;
    const tag = start[2].toLowerCase();
    if (start[1]) {
      const index = stack.findLastIndex(item => item.tag === tag);
      if (index >= 0) stack.length = index;
      continue;
    }
    if (voidTags.has(tag)) continue;
    // Comparisons and markup-like strings inside raw text must never change the surrounding element stack.
    if (tag === "script" || tag === "style" || tag === "iframe" || tag === "noscript" || tag === "title" || tag === "textarea") {
      const end = new RegExp(`</${tag}\\s*>`, "gi");
      end.lastIndex = tokens.lastIndex;
      if (!end.exec(html)) break;
      tokens.lastIndex = end.lastIndex;
      continue;
    }
    if (stack.length >= 256) break;
    const attrs = parseAttributes(token.slice(start[0].length, -1));
    const skip = Boolean(parent?.skip || hidden.has(tag) || "hidden" in attrs || attrs["aria-hidden"] === "true" ||
      /display\s*:\s*none|visibility\s*:\s*hidden|opacity\s*:\s*0(?:;|$)/i.test(attrs.style ?? ""));
    stack.push({ tag, skip, main: Boolean(parent?.main || tag === "article" || tag === "main" || attrs.role === "main") });
  }
  const article = main.join(" ").trim();
  return decodeEntities(article || all.join(" ")).replace(/\s+/g, " ").trim();
}

if (parentPort && workerData && typeof (workerData as { html?: unknown }).html === "string" && typeof (workerData as { baseUrl?: unknown }).baseUrl === "string") {
  const port = parentPort;
  const data = workerData as { html: string; baseUrl: string; body?: boolean };
  try {
    if (data.html.length > MAX_HTML_CHARS) {
      port.postMessage({ ok: false, reason: "HTML payload exceeded maximum length." } satisfies WorkerAnswer);
    } else {
      const head = parseLinkPreviewHtml(data.html, data.baseUrl);
      if (data.body) head.body = pageBody(data.html);
      port.postMessage({ ok: true, head } satisfies WorkerAnswer);
    }
  } catch (error) {
    port.postMessage({ ok: false, reason: error instanceof Error ? error.message : String(error) } satisfies WorkerAnswer);
  }
}
