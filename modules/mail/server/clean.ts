import sanitizeHtml from "sanitize-html";
import { CARD_ATTRIBUTE, type Attachment, type FileCard } from "@open-workspace/mail-contracts";

/*
 * A message's HTML, cleaned on the server before the page shows it (MAIL-060): scripts, forms, handlers, frames,
 * outside style sheets and style blocks are removed; what a style attribute could fetch is taken out of it. Pictures
 * of the message itself (`cid:`) are served from the workspace under the message's own authorization (MAIL-061).
 * Remote pictures, tracking pixels among them, are held back: each keeps its address in `data-remote` and loses its
 * `src`, so that the sender learns nothing until the reader asks, and then the workspace fetches them. Links open in a
 * new tab without telling the page they came from. File cards are found by their mark and their link (MAIL-050).
 */

const TAGS = [
  "a", "abbr", "b", "big", "blockquote", "br", "caption", "center", "cite", "code", "col", "colgroup", "dd", "del", "div", "dl", "dt", "em", "font",
  "h1", "h2", "h3", "h4", "h5", "h6", "hr", "i", "img", "ins", "kbd", "li", "mark", "ol", "p", "pre", "q", "s", "small", "span", "strike", "strong",
  "sub", "sup", "table", "tbody", "td", "tfoot", "th", "thead", "tr", "tt", "u", "ul",
];
const LAYOUT = ["align", "valign", "width", "height", "bgcolor", "color", "border", "cellpadding", "cellspacing", "colspan", "rowspan", "dir", "lang", "title", "style", "face", "size"];
/** What a style may not hold: anything that fetches, or runs. */
const FETCHES = /url\s*\(|expression\s*\(|@import|behavior\s*:|-moz-binding|javascript:/i;

export interface Cleaned {
  html: string;
  /** How many remote pictures were held back. */
  remote: number;
  /** Their addresses, which are all the workspace will fetch for this message. */
  remoteAddresses: string[];
  cards: FileCard[];
}

/**
 * Cleans `html`. `blobAddress` gives the workspace's address of an attachment's bytes, for `cid:` pictures; `fileLink`
 * says whether an address is a link to a file of this workspace, and which one.
 */
export function cleanHtml(html: string, options: { attachments: Attachment[]; blobAddress: (blobId: string, type: string) => string; fileOf: (href: string) => string | undefined }): Cleaned {
  const remoteAddresses: string[] = [];
  const cards: FileCard[] = [];
  const byCid = new Map(options.attachments.filter((attachment) => attachment.cid).map((attachment) => [attachment.cid!.toLowerCase(), attachment]));
  const cleaned = sanitizeHtml(html, {
    allowedTags: TAGS,
    allowedAttributes: { "*": LAYOUT, a: ["href", "name", "target", "rel", CARD_ATTRIBUTE], img: ["src", "alt", "width", "height", "data-remote", "data-cid"] },
    allowedSchemes: ["http", "https", "mailto", "cid", "data"],
    allowedSchemesByTag: { img: ["http", "https", "cid", "data"], a: ["http", "https", "mailto"] },
    allowProtocolRelative: false,
    // Removed with what they hold, not only unwrapped: their text would read as the message's.
    nonTextTags: ["style", "script", "textarea", "option", "noscript", "title", "head", "iframe", "object", "embed", "form", "select", "button", "svg", "math"],
    disallowedTagsMode: "discard",
    transformTags: {
      img: (tag, attributes) => {
        const source = (attributes.src ?? "").trim();
        const kept: Record<string, string> = Object.fromEntries(Object.entries(attributes).filter(([name]) => ["alt", "width", "height", "style"].includes(name)));
        if (/^cid:/i.test(source)) {
          const attachment = byCid.get(source.slice(4).replace(/^<|>$/g, "").toLowerCase());
          return { tagName: "img", attribs: attachment ? { ...kept, src: options.blobAddress(attachment.blobId, attachment.type), "data-cid": attachment.cid! } : kept };
        }
        if (/^https?:\/\//i.test(source)) {
          remoteAddresses.push(source);
          return { tagName: "img", attribs: { ...kept, "data-remote": source } };
        }
        if (/^data:image\/(png|gif|jpeg|webp);base64,/i.test(source)) return { tagName: "img", attribs: { ...kept, src: source } };
        return { tagName: "img", attribs: kept };
      },
      a: (tag, attributes) => {
        const href = (attributes.href ?? "").trim();
        const fileId = href ? options.fileOf(href) : undefined;
        if (fileId && CARD_ATTRIBUTE in attributes) cards.push({ fileId, title: "", url: href });
        const marked = fileId && CARD_ATTRIBUTE in attributes ? { [CARD_ATTRIBUTE]: fileId } : {};
        return { tagName: "a", attribs: href ? { href, target: "_blank", rel: "noopener noreferrer", ...marked } : {} };
      },
    },
    allowedStyles: undefined,
    exclusiveFilter: (frame) => frame.tag === "img" && !frame.attribs.src && !frame.attribs["data-remote"] && !frame.attribs.alt,
    textFilter: (text, tag) => {
      // A card's title is the text of its link.
      const card = cards.at(-1);
      if (tag === "a" && card && !card.title) card.title = text.trim();
      return text;
    },
  });
  // A style attribute that could fetch or run is dropped whole: what it would have drawn is not worth the leak.
  const styled = cleaned.replace(/\sstyle="([^"]*)"/gi, (whole, value: string) => (FETCHES.test(decode(value)) ? "" : whole));
  return { html: styled, remote: remoteAddresses.length, remoteAddresses, cards: cards.map((card) => ({ ...card, title: decode(card.title) || card.url })) };
}

const decode = (text: string) => text.replace(/&quot;/g, "\"").replace(/&#x27;|&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

/** Links to files of this workspace in a plain-text body: what other mail programs show of a card. */
export function cardsInText(text: string, fileOf: (href: string) => string | undefined): FileCard[] {
  const cards: FileCard[] = [];
  for (const match of text.matchAll(/https?:\/\/[^\s<>"]+/g)) {
    const fileId = fileOf(match[0]);
    if (fileId && !cards.some((card) => card.fileId === fileId)) cards.push({ fileId, title: match[0], url: match[0] });
  }
  return cards;
}

/** A card as it travels in a message's HTML: a marked link holding only the title (MAIL-050). */
export function cardHtml(card: FileCard) {
  const escape = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  return `<p><a href="${escape(card.url)}" ${CARD_ATTRIBUTE}="${escape(card.fileId)}">${escape(card.title)}</a></p>`;
}
