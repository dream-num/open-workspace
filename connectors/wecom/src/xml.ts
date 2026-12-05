/*
 * Minimal, zero-dependency XML reader for WeCom callback envelopes and decrypted message payloads.
 * Rejects DOCTYPE/ENTITY declarations, malformed tags and unexpected trailing content. Supports CDATA sections,
 * standard XML character entities, and the shallow nested elements WeCom group robot callbacks use (<From><UserId>,
 * <Text><Content>).
 */

export interface XmlNode {
  /** Text content of direct child elements, keyed by tag name. */
  readonly fields: Readonly<Record<string, string>>;
  /** Nested child elements (one level deep, e.g. <From><UserId>...</UserId></From>). */
  readonly children: Readonly<Record<string, Readonly<Record<string, string>>>>;
  /** Tag names that appeared more than once directly under <xml>. */
  readonly duplicates: ReadonlySet<string>;
}

const forbiddenXml = /<!(?:DOCTYPE|ENTITY)\b/i;

function unescapeXml(text: string): string {
  return text.replace(/&(?:#x([0-9a-fA-F]+)|#(\d+)|(amp|lt|gt|quot|apos));/g, (full, hex?: string, dec?: string, named?: string) => {
    if (hex !== undefined) {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : full;
    }
    if (dec !== undefined) {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : full;
    }
    switch (named) {
      case "amp": return "&";
      case "lt": return "<";
      case "gt": return ">";
      case "quot": return "\"";
      case "apos": return "'";
      default: return full;
    }
  });
}

interface ParsedChildren {
  fields: Record<string, string>;
  children: Record<string, Record<string, string>>;
  duplicates: Set<string>;
  end: number;
}

/** Parses elements inside `text` starting at `offset` until `</closingTag>`. */
function parseElementBody(text: string, offset: number, closingTag: string, allowNested: boolean): ParsedChildren | undefined {
  const fields: Record<string, string> = Object.create(null);
  const children: Record<string, Record<string, string>> = Object.create(null);
  const duplicates = new Set<string>();
  const seen = new Set<string>();
  let pos = offset;
  const endTag = `</${closingTag}>`;

  while (pos < text.length) {
    // Skip inter-element whitespace and XML comments.
    while (pos < text.length) {
      if (/\s/.test(text[pos])) { pos++; continue; }
      if (text.startsWith("<!--", pos)) {
        const commentEnd = text.indexOf("-->", pos + 4);
        if (commentEnd === -1) return undefined;
        pos = commentEnd + 3;
        continue;
      }
      break;
    }
    if (text.startsWith(endTag, pos)) {
      return { fields, children, duplicates, end: pos + endTag.length };
    }
    if (text[pos] !== "<") return undefined;

    // Parse opening tag name (no attributes are used in WeCom callback XML, reject malformed tags).
    const openMatch = /^<([A-Za-z_][A-Za-z0-9_.-]*)(\s*\/?)>/.exec(text.slice(pos));
    if (!openMatch) return undefined;
    const tag = openMatch[1];
    const selfClosing = openMatch[2].endsWith("/");
    pos += openMatch[0].length;

    if (seen.has(tag)) duplicates.add(tag);
    seen.add(tag);

    if (selfClosing) {
      fields[tag] = "";
      continue;
    }

    const innerEndTag = `</${tag}>`;
    // Skip leading whitespace before checking whether the element contains CDATA or nested child elements.
    let probe = pos;
    while (probe < text.length && /\s/.test(text[probe])) probe++;

    if (text.startsWith("<![CDATA[", probe)) {
      const cdataStart = probe + 9;
      const cdataEnd = text.indexOf("]]>", cdataStart);
      if (cdataEnd === -1) return undefined;
      const value = text.slice(cdataStart, cdataEnd);
      let after = cdataEnd + 3;
      while (after < text.length && /\s/.test(text[after])) after++;
      if (!text.startsWith(innerEndTag, after)) return undefined;
      fields[tag] = value;
      pos = after + innerEndTag.length;
      continue;
    }

    if (allowNested && text[probe] === "<" && !text.startsWith(innerEndTag, probe) && !text.startsWith("<!--", probe)) {
      const nested = parseElementBody(text, probe, tag, false);
      if (!nested) return undefined;
      children[tag] = nested.fields;
      pos = nested.end;
      continue;
    }

    // Plain text content up to the matching closing tag.
    const closeIndex = text.indexOf(innerEndTag, pos);
    if (closeIndex === -1) return undefined;
    const rawValue = text.slice(pos, closeIndex);
    // Reject unexpected raw tags inside leaf text.
    if (rawValue.includes("<")) return undefined;
    fields[tag] = unescapeXml(rawValue);
    pos = closeIndex + innerEndTag.length;
  }
  return undefined;
}

/** Parses a WeCom `<xml>...</xml>` document into its direct fields and one-level nested children. */
export function parseWecomXml(raw: string): XmlNode | undefined {
  if (typeof raw !== "string" || raw.length === 0 || forbiddenXml.test(raw)) return undefined;
  let pos = 0;
  // Optional UTF-8 BOM and leading whitespace.
  if (raw.charCodeAt(0) === 0xfeff) pos = 1;
  while (pos < raw.length && /\s/.test(raw[pos])) pos++;
  // Optional XML declaration.
  if (raw.startsWith("<?xml", pos)) {
    const declEnd = raw.indexOf("?>", pos + 5);
    if (declEnd === -1) return undefined;
    pos = declEnd + 2;
    while (pos < raw.length && /\s/.test(raw[pos])) pos++;
  }
  if (!raw.startsWith("<xml>", pos)) return undefined;
  const parsed = parseElementBody(raw, pos + 5, "xml", true);
  if (!parsed) return undefined;
  // Ensure only whitespace remains after </xml>.
  if (raw.slice(parsed.end).trim().length !== 0) return undefined;
  return { fields: parsed.fields, children: parsed.children, duplicates: parsed.duplicates };
}

/** Extracts the single `<Encrypt>` element from an outer WeCom callback XML envelope. */
export function extractEncrypt(raw: string): string | undefined {
  const xml = parseWecomXml(raw);
  if (!xml || xml.duplicates.has("Encrypt")) return undefined;
  const encrypt = xml.fields.Encrypt;
  return typeof encrypt === "string" && encrypt.length > 0 ? encrypt : undefined;
}
