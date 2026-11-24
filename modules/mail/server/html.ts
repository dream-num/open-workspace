/*
 * Cleaning a message's HTML (E4; MAIL-060). Whatever a message says, what leaves the server keeps only elements and
 * attributes that draw text, tables and pictures: no script, no form or its fields, no frame or object, no handler,
 * no outside style sheet, no address a link or a style could call out to. Remote pictures are not fetched by the
 * reader's browser: each is replaced by a placeholder that names its place in a list, and the workspace fetches it
 * on request (remote.ts), so that the sender learns neither the reader's address nor when they read. A picture of the
 * message itself is named by its Content-ID, for the page to put in place from the message's own files.
 *
 * Web Mail draws the result in a sandboxed frame without scripts and with a content security policy that allows
 * pictures from data addresses only, so a mistake here still fetches nothing and runs nothing.
 */

/** Elements kept, with their content. Anything else is dropped and its content kept, unless it is below. */
const KEPT = new Set([
  "a", "abbr", "address", "article", "aside", "b", "bdi", "bdo", "big", "blockquote", "br", "caption", "center", "cite", "code", "col", "colgroup",
  "dd", "del", "details", "dfn", "div", "dl", "dt", "em", "figcaption", "figure", "font", "footer", "h1", "h2", "h3", "h4", "h5", "h6", "header", "hr",
  "i", "img", "ins", "kbd", "li", "main", "mark", "nav", "ol", "p", "pre", "q", "s", "samp", "section", "small", "span", "strike", "strong", "sub",
  "summary", "sup", "table", "tbody", "td", "tfoot", "th", "thead", "time", "tr", "tt", "u", "ul", "var", "wbr", "style",
]);
/** Elements dropped with everything inside them. */
const DROPPED = new Set([
  "script", "noscript", "iframe", "frame", "frameset", "object", "embed", "applet", "template", "head", "title", "meta", "link", "base",
  "input", "button", "select", "textarea", "option", "optgroup", "datalist", "output", "svg", "math", "audio", "video", "source", "track",
  "canvas", "map", "area", "portal", "dialog", "xml",
]);
/** Elements whose content is text, not markup, up to their end tag. */
const RAW = new Set(["script", "style", "textarea", "title", "xmp", "noscript", "iframe", "noembed", "noframes", "template", "svg", "math"]);
const VOID = new Set(["br", "col", "hr", "img", "wbr"]);

/** Attributes kept on every element, besides the ones handled apart (href, src, style). */
const ATTRIBUTES = new Set([
  "align", "alt", "bgcolor", "border", "cellpadding", "cellspacing", "class", "color", "cols", "colspan", "dir", "face", "headers", "height",
  "hspace", "lang", "nowrap", "open", "rowspan", "scope", "size", "span", "start", "summary", "title", "type", "valign", "vspace", "width", "datetime", "reversed",
]);
/** Pictures given in the message itself as data addresses: raster formats only, never SVG, which can hold scripts. */
const DATA_IMAGE = /^data:image\/(png|gif|jpe?g|webp|bmp);base64,[a-z0-9+/=\s]+$/i;

export interface CleanedHtml {
  html: string;
  /** The remote pictures held back, in the order of their placeholders' `data-remote`. */
  remote: string[];
  /** The Content-IDs the HTML shows pictures by. */
  inline: string[];
}

const escapeAttribute = (value: string) => value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const ENTITY = /&(#x[0-9a-f]+|#[0-9]+|[a-z]+);?/gi;
const NAMED: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: " ", colon: ":", tab: "\t", newline: "\n" };
/** An attribute's value as the browser reads it: character references decoded. */
function decoded(value: string) {
  return value.replace(ENTITY, (whole, name: string) => {
    if (name[0] === "#") {
      const code = name[1].toLowerCase() === "x" ? Number.parseInt(name.slice(2), 16) : Number.parseInt(name.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
    }
    return NAMED[name.toLowerCase()] ?? whole;
  });
}

/** Where a link may lead: the web and mail addresses, nothing a browser would run or open in place. */
function safeLink(value: string): string | undefined {
  // eslint-disable-next-line no-control-regex
  const link = decoded(value).replace(/[\u0000- \u007f-\u009f]/g, "");
  return /^(https?:|mailto:)/i.test(link) ? link : undefined;
}

/**
 * A style attribute or sheet without anything that calls out or runs: `url(…)` other than a data picture, `@import`,
 * old engines' `expression`, `behavior` and `-moz-binding`, and `position: fixed`, which would cover the page.
 */
export function cleanStyle(style: string): string {
  return decoded(style)
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/@import[^;]*;?/gi, "")
    .replace(/url\s*\(\s*(['"]?)(.*?)\1\s*\)/gi, (whole, _quote: string, target: string) => DATA_IMAGE.test(target.trim()) ? whole : "none")
    .replace(/expression\s*\(/gi, "(")
    .replace(/(behavior|-moz-binding)\s*:[^;}]*/gi, "")
    .replace(/position\s*:\s*fixed/gi, "position:static")
    .replace(/[<>]/g, "");
}

/** The attributes of a start tag, by lower-case name, first value kept. */
function attributesOf(text: string): Map<string, string> {
  const found = new Map<string, string>();
  for (const match of text.matchAll(/([^\s"'>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g)) {
    const name = match[1].toLowerCase();
    if (!found.has(name)) found.set(name, match[2] ?? match[3] ?? match[4] ?? "");
  }
  return found;
}

const TAG = /<!--[\s\S]*?(?:-->|$)|<!\[CDATA\[[\s\S]*?(?:\]\]>|$)|<![^>]*>?|<\?[^>]*>?|<(\/?)([a-zA-Z][a-zA-Z0-9:-]*)((?:[^>"']|"[^"]*"|'[^']*')*)>/g;

/** Cleans a message's HTML, holding remote pictures back. The body's own content is kept; the document around it goes. */
export function cleanHtml(source: string): CleanedHtml {
  const remote: string[] = [];
  const inline: string[] = [];
  const out: string[] = [];
  const open: string[] = [];
  const text = (value: string) => value.replace(/</g, "&lt;").replace(/>/g, "&gt;");
  let at = 0;
  TAG.lastIndex = 0;
  for (let match = TAG.exec(source); match; match = TAG.exec(source)) {
    out.push(text(source.slice(at, match.index)));
    at = TAG.lastIndex;
    const [, closing, rawName, rest] = match;
    if (!rawName) continue; // a comment, CDATA, a declaration or a processing instruction
    const name = rawName.toLowerCase();
    if (closing) {
      if (!KEPT.has(name) || VOID.has(name)) continue;
      const index = open.lastIndexOf(name);
      if (index < 0) continue;
      // Elements left open inside it are closed with it, so that nothing spills out of the element.
      while (open.length > index) out.push(`</${open.pop()}>`);
      continue;
    }
    if (RAW.has(name)) {
      // Its content runs to its own end tag, whatever it holds.
      const end = new RegExp(`</${name}\\s*>`, "i");
      const found = end.exec(source.slice(at));
      const content = found ? source.slice(at, at + found.index) : source.slice(at);
      at = found ? at + found.index + found[0].length : source.length;
      TAG.lastIndex = at;
      if (name === "style") out.push(`<style>${cleanStyle(content)}</style>`);
      continue;
    }
    if (DROPPED.has(name) || !KEPT.has(name)) {
      // An element dropped with its content: skip to its end tag.
      if (DROPPED.has(name) && !/\/\s*$/.test(rest)) {
        const end = new RegExp(`</${name}\\s*>`, "i");
        const found = end.exec(source.slice(at));
        if (found) { at += found.index + found[0].length; TAG.lastIndex = at; }
      }
      continue;
    }
    const given = attributesOf(rest);
    const kept: string[] = [];
    for (const [key, value] of given) {
      if (ATTRIBUTES.has(key)) kept.push(`${key}="${escapeAttribute(decoded(value))}"`);
      else if (key === "style") { const style = cleanStyle(value).trim(); if (style) kept.push(`style="${escapeAttribute(style)}"`); }
    }
    if (name === "a") {
      const link = given.has("href") ? safeLink(given.get("href")!) : undefined;
      if (link) kept.push(`href="${escapeAttribute(link)}"`, `target="_blank"`, `rel="noopener noreferrer"`);
    }
    if (name === "img") {
      const src = decoded(given.get("src") ?? "").trim();
      if (/^cid:/i.test(src)) {
        const cid = src.slice(4).replace(/^<|>$/g, "");
        if (!inline.includes(cid)) inline.push(cid);
        kept.push(`data-cid="${escapeAttribute(cid)}"`);
      } else if (DATA_IMAGE.test(src)) {
        kept.push(`src="${escapeAttribute(src.replace(/\s+/g, ""))}"`);
      } else if (/^(https?:)?\/\//i.test(src)) {
        const address = src.startsWith("//") ? `https:${src}` : src;
        let index = remote.indexOf(address);
        if (index < 0) index = remote.push(address) - 1;
        kept.push(`data-remote="${index}"`);
      }
    }
    out.push(`<${name}${kept.length ? ` ${kept.join(" ")}` : ""}>`);
    if (!VOID.has(name) && !/\/\s*$/.test(rest)) open.push(name);
  }
  out.push(text(source.slice(at)));
  while (open.length) out.push(`</${open.pop()}>`);
  return { html: out.join("").trim(), remote, inline };
}

/** The remote pictures a message's HTML would fetch, in the order cleanHtml numbers them. */
export const remotePictures = (source: string) => cleanHtml(source).remote;

/** Puts a picture in place of each placeholder whose Content-ID or place is given, as a data address. */
export function fillPictures(html: string, pictures: { cid?: Record<string, string>; remote?: Record<number, string> }): string {
  return html
    .replace(/data-cid="([^"]*)"/g, (whole, cid: string) => {
      const found = pictures.cid?.[decoded(cid)];
      return found && DATA_IMAGE.test(found) ? `src="${escapeAttribute(found)}"` : whole;
    })
    .replace(/data-remote="(\d+)"/g, (whole, index: string) => {
      const found = pictures.remote?.[Number(index)];
      return found && DATA_IMAGE.test(found) ? `src="${escapeAttribute(found)}"` : whole;
    });
}
