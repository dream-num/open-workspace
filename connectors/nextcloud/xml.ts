/*
 * The little of XML a WebDAV answer needs, read here so that the connector brings no parser with it (W11): elements
 * with their namespaces, text, CDATA and the five named and the numeric character references. What an answer to
 * PROPFIND never holds is refused instead of guessed at: a document type, and with it every entity a document could
 * define, so that no answer can make the reader fetch, expand or repeat anything. Depth and size are bounded.
 */

export interface XmlElement {
  /** The namespace the element's prefix stands for, or "" for none. */
  namespace: string;
  /** The name without its prefix. */
  name: string;
  children: XmlElement[];
  /** The element's own text, with its character references read. */
  text: string;
}

/** An answer that is not the XML it should be. The message says what, never the answer itself. */
export class XmlError extends Error {}

const MAX_DEPTH = 64;
const MAX_ELEMENTS = 200_000;
const named: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'" };

function unescaped(text: string) {
  return text.replace(/&(#x[0-9a-fA-F]{1,6}|#[0-9]{1,7}|[A-Za-z]+);/g, (whole, reference: string) => {
    if (reference[0] !== "#") {
      if (Object.hasOwn(named, reference)) return named[reference];
      throw new XmlError(`It uses an entity it does not define (&${reference};).`);
    }
    const code = reference[1] === "x" ? parseInt(reference.slice(2), 16) : parseInt(reference.slice(1), 10);
    if (!(code > 0 && code <= 0x10ffff) || (code >= 0xd800 && code <= 0xdfff)) throw new XmlError("It holds a character reference that names no character.");
    return String.fromCodePoint(code);
  });
}

/** The root element of a document. */
export function parseXml(source: string): XmlElement {
  let at = source.charCodeAt(0) === 0xfeff ? 1 : 0;
  let count = 0;
  let root: XmlElement | undefined;
  const open: { element: XmlElement; tag: string; scope: Map<string, string> }[] = [];
  const top = new Map<string, string>([["xml", "http://www.w3.org/XML/1998/namespace"]]);
  while (at < source.length) {
    const next = source.indexOf("<", at);
    const text = source.slice(at, next < 0 ? source.length : next);
    if (text) {
      if (open.length) open[open.length - 1].element.text += unescaped(text);
      else if (text.trim()) throw new XmlError("It has text outside its root element.");
    }
    if (next < 0) break;
    if (source.startsWith("<!--", next)) {
      const end = source.indexOf("-->", next + 4);
      if (end < 0) throw new XmlError("A comment does not end.");
      at = end + 3;
    } else if (source.startsWith("<![CDATA[", next)) {
      const end = source.indexOf("]]>", next + 9);
      if (end < 0 || !open.length) throw new XmlError("A CDATA section is out of place.");
      open[open.length - 1].element.text += source.slice(next + 9, end);
      at = end + 3;
    } else if (source.startsWith("<?", next)) {
      const end = source.indexOf("?>", next + 2);
      if (end < 0) throw new XmlError("A processing instruction does not end.");
      at = end + 2;
    } else if (source.startsWith("<!", next)) {
      // A document type could define entities; an answer to PROPFIND has none, and one that does is not read.
      throw new XmlError("It declares a document type, which is not read.");
    } else if (source[next + 1] === "/") {
      const end = source.indexOf(">", next);
      if (end < 0) throw new XmlError("A closing tag does not end.");
      const closing = open.pop();
      if (!closing || closing.tag !== source.slice(next + 2, end).trim()) throw new XmlError("A closing tag closes nothing that is open.");
      at = end + 1;
    } else {
      const end = tagEnd(source, next);
      const selfClosing = source[end - 1] === "/";
      const inner = source.slice(next + 1, selfClosing ? end - 1 : end);
      const tag = /^[^\s/>]+/.exec(inner)?.[0];
      if (!tag || !/^[A-Za-z_][\w.-]*(:[A-Za-z_][\w.-]*)?$/.test(tag)) throw new XmlError("A tag has no name that can be read.");
      const scope = new Map(open.length ? open[open.length - 1].scope : top);
      const attributes = /([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
      for (let found = attributes.exec(inner.slice(tag.length)); found; found = attributes.exec(inner.slice(tag.length))) {
        const value = unescaped(found[2] ?? found[3] ?? "");
        if (found[1] === "xmlns") scope.set("", value);
        else if (found[1].startsWith("xmlns:")) scope.set(found[1].slice(6), value);
      }
      const colon = tag.indexOf(":");
      const prefix = colon < 0 ? "" : tag.slice(0, colon);
      if (prefix && !scope.has(prefix)) throw new XmlError(`It uses the prefix ${prefix} without declaring it.`);
      const element: XmlElement = { namespace: scope.get(prefix) ?? "", name: colon < 0 ? tag : tag.slice(colon + 1), children: [], text: "" };
      if (++count > MAX_ELEMENTS) throw new XmlError("It has more elements than are read.");
      if (open.length) open[open.length - 1].element.children.push(element);
      else if (root) throw new XmlError("It has two root elements.");
      else root = element;
      if (!selfClosing) {
        if (open.length >= MAX_DEPTH) throw new XmlError("It is nested deeper than is read.");
        open.push({ element, tag, scope });
      }
      at = end + 1;
    }
  }
  if (open.length || !root) throw new XmlError("It ends before its root element does.");
  return root;
}

/** Where a start tag's `>` is, past any `>` inside a quoted attribute value. */
function tagEnd(source: string, from: number) {
  let quote = "";
  for (let index = from + 1; index < source.length; index++) {
    const character = source[index];
    if (quote) { if (character === quote) quote = ""; }
    else if (character === "\"" || character === "'") quote = character;
    else if (character === ">") return index;
  }
  throw new XmlError("A tag does not end.");
}

/** The first child of an element with a name in a namespace. */
export const child = (element: XmlElement | undefined, namespace: string, name: string) =>
  element?.children.find((entry) => entry.namespace === namespace && entry.name === name);
export const children = (element: XmlElement | undefined, namespace: string, name: string) =>
  element?.children.filter((entry) => entry.namespace === namespace && entry.name === name) ?? [];
