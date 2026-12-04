import { createHash, sign, timingSafeEqual, verify, type KeyObject } from "node:crypto";

/*
 * Strict, zero-dependency XML parser, Exclusive/Inclusive XML Canonicalizer (c14n / exc-c14n), and XMLDSig
 * verifier/signer built purely on Node's `node:crypto` (BP18, ADP-060).
 *
 * Security invariants enforced here:
 *  - Refuses any DOCTYPE, ENTITY, ELEMENT, ATTLIST, NOTATION, or unknown entity reference (XXE & Billion Laughs).
 *  - Refuses duplicate attributes on any element and enforces strict tag nesting.
 *  - Refuses SHA-1, HMAC, XSLT, XPath, and unknown transforms in XMLDSig.
 *  - Verifies signatures strictly with the caller-supplied public key (never trusts embedded <ds:KeyInfo>).
 *  - Enforces enveloped signature placement (direct child of the signed element), single <ds:Reference>, and
 *    document-wide uniqueness of the referenced ID attribute to defeat XML Signature Wrapping (XSW).
 */

export const XMLDSIG_NS = "http://www.w3.org/2000/09/xmldsig#";
export const EXC_C14N_NS = "http://www.w3.org/2001/10/xml-exc-c14n#";
export const EXC_C14N_WITH_COMMENTS = "http://www.w3.org/2001/10/xml-exc-c14n#WithComments";
export const INC_C14N_NS = "http://www.w3.org/TR/2001/REC-xml-c14n-20010315";
export const INC_C14N_WITH_COMMENTS = "http://www.w3.org/TR/2001/REC-xml-c14n-20010315#WithComments";
export const ENVELOPED_SIG_TRANSFORM = "http://www.w3.org/2000/09/xmldsig#enveloped-signature";
const XML_NS = "http://www.w3.org/XML/1998/namespace";
const XMLNS_NS = "http://www.w3.org/2000/xmlns/";

/** Maximum raw XML payload accepted for SAML responses (256 KiB). */
export const MAX_XML_BYTES = 256 * 1024;

export class XmlSecurityError extends Error {
  readonly reason: string;
  constructor(reason: string, message: string) {
    super(message);
    this.reason = reason;
  }
}

export interface XmlAttribute {
  name: string;
  prefix: string;
  localName: string;
  namespaceUri: string;
  value: string;
}

export interface XmlTextNode {
  kind: "text";
  value: string;
}

export interface XmlCommentNode {
  kind: "comment";
  value: string;
}

export interface XmlElement {
  kind: "element";
  name: string;
  prefix: string;
  localName: string;
  namespaceUri: string;
  /** Non-namespace attributes on this element. */
  attributes: XmlAttribute[];
  /** Namespace declarations declared directly on this element (prefix -> URI; "" for default xmlns). */
  declaredNamespaces: Map<string, string>;
  /** Full in-scope namespace map at this element (prefix -> URI). */
  namespaces: Map<string, string>;
  children: (XmlElement | XmlTextNode | XmlCommentNode)[];
  parent?: XmlElement;
}

const PREDEFINED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: "\"",
  apos: "'",
};

/** Legal XML 1.0 Section 2.2 character code points (forbids NUL, control chars other than TAB/LF/CR, surrogates, and non-characters). */
const validXmlCodePoint = (code: number) =>
  code === 0x9 || code === 0xa || code === 0xd
  || (code >= 0x20 && code <= 0xd7ff)
  || (code >= 0xe000 && code <= 0xfffd)
  || (code >= 0x10000 && code <= 0x10ffff);

/**
 * Single-pass O(N) XML entity decoder. Rejects bare '&', malformed numeric references,
 * illegal control code points, and any custom/external entity names (XXE defense).
 */
function decodeEntities(raw: string): string {
  if (!raw.includes("&")) return raw;
  let out = "";
  let pos = 0;
  while (pos < raw.length) {
    const amp = raw.indexOf("&", pos);
    if (amp === -1) {
      out += raw.slice(pos);
      break;
    }
    out += raw.slice(pos, amp);
    const semi = raw.indexOf(";", amp + 1);
    if (semi === -1 || semi === amp + 1) {
      throw new XmlSecurityError("malformed_xml", "Unescaped '&' in XML.");
    }
    const entity = raw.slice(amp + 1, semi);
    if (entity.includes("&") || /\s/.test(entity)) {
      throw new XmlSecurityError("malformed_xml", "Unescaped '&' or whitespace in XML entity reference.");
    }
    if (Object.hasOwn(PREDEFINED_ENTITIES, entity)) {
      out += PREDEFINED_ENTITIES[entity];
    } else if (entity.startsWith("#x") || entity.startsWith("#X")) {
      const hex = entity.slice(2);
      if (!/^[0-9a-fA-F]{1,8}$/.test(hex)) {
        throw new XmlSecurityError("malformed_xml", "Invalid hexadecimal character reference in XML.");
      }
      const code = Number.parseInt(hex, 16);
      if (!validXmlCodePoint(code)) {
        throw new XmlSecurityError("malformed_xml", "Illegal XML character reference code point.");
      }
      out += String.fromCodePoint(code);
    } else if (entity.startsWith("#")) {
      const dec = entity.slice(1);
      if (!/^[0-9]{1,8}$/.test(dec)) {
        throw new XmlSecurityError("malformed_xml", "Invalid numeric character reference in XML.");
      }
      const code = Number.parseInt(dec, 10);
      if (!validXmlCodePoint(code)) {
        throw new XmlSecurityError("malformed_xml", "Illegal XML character reference code point.");
      }
      out += String.fromCodePoint(code);
    } else {
      throw new XmlSecurityError("xxe_rejected", `Disallowed XML entity reference: &${entity};`);
    }
    pos = semi + 1;
  }
  return out;
}

function splitQName(name: string): { prefix: string; localName: string } {
  const index = name.indexOf(":");
  if (index === -1) return { prefix: "", localName: name };
  const prefix = name.slice(0, index);
  const localName = name.slice(index + 1);
  if (!prefix || !localName || localName.includes(":")) {
    throw new XmlSecurityError("malformed_xml", `Invalid XML QName: ${name}`);
  }
  return { prefix, localName };
}

/**
 * Strictly parses an XML document into an element tree. Rejects DTDs, entities, oversized payloads,
 * duplicate attributes, and malformed markup.
 */
export function parseXml(source: string): XmlElement {
  if (typeof source !== "string" || source.length === 0) {
    throw new XmlSecurityError("malformed_xml", "XML document is empty.");
  }
  if (Buffer.byteLength(source, "utf8") > MAX_XML_BYTES) {
    throw new XmlSecurityError("malformed_xml", "XML document exceeds maximum allowed size.");
  }
  // Reject DTD / entity declarations anywhere in the document before parsing (XXE & Billion Laughs defense).
  if (/<!\s*(DOCTYPE|ENTITY|ELEMENT|ATTLIST|NOTATION)\b/i.test(source)) {
    throw new XmlSecurityError("xxe_rejected", "XML document type declarations and custom entities are forbidden.");
  }
  // Normalize CRLF / CR to LF per XML 1.0 Section 2.11.
  const xml = source.replace(/\r\n?/g, "\n");
  let pos = 0;
  const len = xml.length;
  // Strip UTF-8 BOM if present.
  if (xml.charCodeAt(0) === 0xfeff) pos = 1;

  const skipWs = () => { while (pos < len && (xml[pos] === " " || xml[pos] === "\t" || xml[pos] === "\n")) pos++; };

  skipWs();
  // Allow an optional leading <?xml ...?> declaration only.
  if (xml.startsWith("<?xml", pos) && (xml[pos + 5] === " " || xml[pos + 5] === "\t" || xml[pos + 5] === "\n")) {
    const end = xml.indexOf("?>", pos + 5);
    if (end === -1) throw new XmlSecurityError("malformed_xml", "Unterminated XML declaration.");
    pos = end + 2;
  }

  let root: XmlElement | undefined;
  const stack: XmlElement[] = [];

  while (pos < len) {
    if (xml[pos] === "<") {
      if (xml.startsWith("<!--", pos)) {
        const end = xml.indexOf("-->", pos + 4);
        if (end === -1) throw new XmlSecurityError("malformed_xml", "Unterminated XML comment.");
        const value = xml.slice(pos + 4, end);
        if (value.includes("--")) throw new XmlSecurityError("malformed_xml", "Invalid '--' inside XML comment.");
        if (stack.length > 0) stack[stack.length - 1].children.push({ kind: "comment", value });
        pos = end + 3;
        continue;
      }
      if (xml.startsWith("<![CDATA[", pos)) {
        if (stack.length === 0) throw new XmlSecurityError("malformed_xml", "CDATA outside root element.");
        const end = xml.indexOf("]]>", pos + 9);
        if (end === -1) throw new XmlSecurityError("malformed_xml", "Unterminated CDATA section.");
        stack[stack.length - 1].children.push({ kind: "text", value: xml.slice(pos + 9, end) });
        pos = end + 3;
        continue;
      }
      if (xml.startsWith("<?", pos)) {
        throw new XmlSecurityError("malformed_xml", "Processing instructions are not permitted.");
      }
      if (xml.startsWith("<!", pos)) {
        throw new XmlSecurityError("xxe_rejected", "Disallowed XML declaration.");
      }
      if (xml[pos + 1] === "/") {
        pos += 2;
        const start = pos;
        while (pos < len && xml[pos] !== ">" && xml[pos] !== " " && xml[pos] !== "\t" && xml[pos] !== "\n") pos++;
        const closeName = xml.slice(start, pos);
        skipWs();
        if (xml[pos] !== ">") throw new XmlSecurityError("malformed_xml", `Malformed closing tag for ${closeName}.`);
        pos++;
        const open = stack.pop();
        if (!open || open.name !== closeName) {
          throw new XmlSecurityError("malformed_xml", `Mismatched closing tag </${closeName}>.`);
        }
        continue;
      }

      // Opening tag
      if (root && stack.length === 0) {
        throw new XmlSecurityError("malformed_xml", "XML document contains multiple root elements.");
      }
      pos++; // skip '<'
      const nameStart = pos;
      while (pos < len && !/[\s/>]/.test(xml[pos])) pos++;
      const tagName = xml.slice(nameStart, pos);
      if (!tagName || !/^[A-Za-z_][\w.:-]*$/.test(tagName)) {
        throw new XmlSecurityError("malformed_xml", `Invalid XML element name: ${tagName}`);
      }

      const rawAttrs: { name: string; value: string }[] = [];
      const seenAttrs = new Set<string>();
      let selfClosing = false;

      while (pos < len) {
        skipWs();
        if (xml[pos] === ">") { pos++; break; }
        if (xml[pos] === "/" && xml[pos + 1] === ">") { selfClosing = true; pos += 2; break; }
        const attrStart = pos;
        while (pos < len && !/[\s=/>]/.test(xml[pos])) pos++;
        const attrName = xml.slice(attrStart, pos);
        if (!attrName || !/^[A-Za-z_][\w.:-]*$/.test(attrName)) {
          throw new XmlSecurityError("malformed_xml", `Invalid XML attribute name: ${attrName}`);
        }
        if (seenAttrs.has(attrName)) {
          throw new XmlSecurityError("malformed_xml", `Duplicate attribute ${attrName} on <${tagName}>.`);
        }
        seenAttrs.add(attrName);
        skipWs();
        if (xml[pos] !== "=") throw new XmlSecurityError("malformed_xml", `Expected '=' after attribute ${attrName}.`);
        pos++;
        skipWs();
        const quote = xml[pos];
        if (quote !== "\"" && quote !== "'") {
          throw new XmlSecurityError("malformed_xml", `Expected quoted value for attribute ${attrName}.`);
        }
        pos++;
        const valStart = pos;
        while (pos < len && xml[pos] !== quote) {
          if (xml[pos] === "<") throw new XmlSecurityError("malformed_xml", `Unescaped '<' in attribute ${attrName}.`);
          pos++;
        }
        if (pos >= len) throw new XmlSecurityError("malformed_xml", `Unterminated attribute value for ${attrName}.`);
        const attrRaw = xml.slice(valStart, pos);
        pos++; // skip closing quote
        rawAttrs.push({ name: attrName, value: decodeEntities(attrRaw) });
      }

      const parent = stack[stack.length - 1];
      const namespaces = new Map<string, string>(parent ? parent.namespaces : [["xml", XML_NS]]);
      const declaredNamespaces = new Map<string, string>();
      for (const attr of rawAttrs) {
        if (attr.name === "xmlns") {
          declaredNamespaces.set("", attr.value);
          namespaces.set("", attr.value);
        } else if (attr.name.startsWith("xmlns:")) {
          const nsPrefix = attr.name.slice(6);
          if (!nsPrefix || nsPrefix === "xml" || nsPrefix === "xmlns") {
            throw new XmlSecurityError("malformed_xml", `Invalid namespace prefix declaration: ${attr.name}`);
          }
          declaredNamespaces.set(nsPrefix, attr.value);
          namespaces.set(nsPrefix, attr.value);
        }
      }

      const { prefix, localName } = splitQName(tagName);
      const namespaceUri = prefix ? namespaces.get(prefix) : (namespaces.get("") ?? "");
      if (prefix && namespaceUri === undefined) {
        throw new XmlSecurityError("malformed_xml", `Undeclared namespace prefix '${prefix}' on <${tagName}>.`);
      }

      const attributes: XmlAttribute[] = [];
      const seenExpanded = new Set<string>();
      for (const attr of rawAttrs) {
        if (attr.name === "xmlns" || attr.name.startsWith("xmlns:")) continue;
        const part = splitQName(attr.name);
        const attrNs = part.prefix ? namespaces.get(part.prefix) : "";
        if (part.prefix && attrNs === undefined) {
          throw new XmlSecurityError("malformed_xml", `Undeclared attribute namespace prefix '${part.prefix}'.`);
        }
        if (attrNs === XMLNS_NS) throw new XmlSecurityError("malformed_xml", "Invalid xmlns namespace URI.");
        const expandedKey = `${attrNs}\0${part.localName}`;
        if (seenExpanded.has(expandedKey)) {
          throw new XmlSecurityError("malformed_xml", `Duplicate expanded attribute {${attrNs}}${part.localName}.`);
        }
        seenExpanded.add(expandedKey);
        attributes.push({ name: attr.name, prefix: part.prefix, localName: part.localName, namespaceUri: attrNs ?? "", value: attr.value });
      }

      const element: XmlElement = {
        kind: "element", name: tagName, prefix, localName, namespaceUri: namespaceUri ?? "",
        attributes, declaredNamespaces, namespaces, children: [], parent,
      };
      if (parent) parent.children.push(element);
      else root = element;
      if (!selfClosing) {
        stack.push(element);
        if (stack.length > 64) throw new XmlSecurityError("malformed_xml", "XML nesting depth limit exceeded.");
      }
    } else {
      const nextTag = xml.indexOf("<", pos);
      const textRaw = nextTag === -1 ? xml.slice(pos) : xml.slice(pos, nextTag);
      pos = nextTag === -1 ? len : nextTag;
      if (stack.length === 0) {
        if (textRaw.trim().length > 0) throw new XmlSecurityError("malformed_xml", "Unexpected character data outside root element.");
      } else {
        if (textRaw.includes("]]>")) throw new XmlSecurityError("malformed_xml", "Invalid ']]>' sequence in text.");
        stack[stack.length - 1].children.push({ kind: "text", value: decodeEntities(textRaw) });
      }
    }
  }

  if (stack.length > 0) throw new XmlSecurityError("malformed_xml", `Unclosed XML element <${stack[stack.length - 1].name}>.`);
  if (!root) throw new XmlSecurityError("malformed_xml", "XML document has no root element.");
  return root;
}

/** Direct child elements matching localName and optional namespaceUri. */
export function childElements(element: XmlElement, localName?: string, namespaceUri?: string): XmlElement[] {
  return element.children.filter((child): child is XmlElement =>
    child.kind === "element"
    && (localName === undefined || child.localName === localName)
    && (namespaceUri === undefined || child.namespaceUri === namespaceUri));
}

/** All descendant elements (including root) matching a predicate. */
export function findAllElements(root: XmlElement, predicate: (element: XmlElement) => boolean): XmlElement[] {
  const found: XmlElement[] = [];
  const walk = (node: XmlElement) => {
    if (predicate(node)) found.push(node);
    for (const child of node.children) {
      if (child.kind === "element") walk(child);
    }
  };
  walk(root);
  return found;
}

/** Attribute value by local name (in no namespace unless specified). */
export function attrValue(element: XmlElement, localName: string, namespaceUri = ""): string | undefined {
  return element.attributes.find((attr) => attr.localName === localName && attr.namespaceUri === namespaceUri)?.value;
}

/** Concatenated text content of an element (direct text nodes and nested text). */
export function textContent(element: XmlElement): string {
  let out = "";
  for (const child of element.children) {
    if (child.kind === "text") out += child.value;
    else if (child.kind === "element") out += textContent(child);
  }
  return out;
}

/* ---- Exclusive & Inclusive XML Canonicalization (W3C exc-c14n / xml-c14n) ---- */

function escapeText(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\r/g, "&#xD;");
}

function escapeAttr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/"/g, "&quot;")
    .replace(/\t/g, "&#x9;")
    .replace(/\n/g, "&#xA;")
    .replace(/\r/g, "&#xD;");
}

const codePointCompare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

export interface CanonicalizeOptions {
  exclusive: boolean;
  withComments?: boolean;
  inclusivePrefixes?: Set<string>;
  /** Exact element instance excluded from output (used for enveloped-signature transform). */
  exclude?: XmlElement;
}

export function canonicalize(root: XmlElement, options: CanonicalizeOptions): string {
  const { exclusive, withComments = false, inclusivePrefixes = new Set<string>(), exclude } = options;

  function render(node: XmlElement, renderedNs: Map<string, string>): string {
    if (node === exclude) return "";
    const nextRendered = new Map(renderedNs);
    const nsToEmit: [string, string][] = [];

    if (exclusive) {
      const utilized = new Set<string>();
      utilized.add(node.prefix);
      for (const attr of node.attributes) {
        if (attr.prefix) utilized.add(attr.prefix);
      }
      for (const prefix of inclusivePrefixes) {
        const key = prefix === "#default" ? "" : prefix;
        if (node.namespaces.has(key)) utilized.add(key);
      }
      for (const prefix of utilized) {
        if (prefix === "xml") continue;
        const uri = node.namespaces.get(prefix) ?? "";
        const already = nextRendered.get(prefix);
        if (prefix === "") {
          if (uri === "" && (already === undefined || already === "")) continue;
          if (already !== uri) {
            nsToEmit.push(["", uri]);
            nextRendered.set("", uri);
          }
        } else if (uri && already !== uri) {
          nsToEmit.push([prefix, uri]);
          nextRendered.set(prefix, uri);
        }
      }
    } else {
      for (const [prefix, uri] of node.namespaces) {
        if (prefix === "xml") continue;
        const already = nextRendered.get(prefix);
        if (prefix === "") {
          if (uri === "" && (already === undefined || already === "")) continue;
          if (already !== uri) {
            nsToEmit.push(["", uri]);
            nextRendered.set("", uri);
          }
        } else if (uri && already !== uri) {
          nsToEmit.push([prefix, uri]);
          nextRendered.set(prefix, uri);
        }
      }
    }

    nsToEmit.sort((left, right) => {
      if (left[0] === "") return -1;
      if (right[0] === "") return 1;
      return codePointCompare(left[0], right[0]);
    });

    const sortedAttrs = [...node.attributes].sort((left, right) =>
      codePointCompare(left.namespaceUri, right.namespaceUri) || codePointCompare(left.localName, right.localName));

    let out = `<${node.name}`;
    for (const [prefix, uri] of nsToEmit) {
      out += prefix === "" ? ` xmlns="${escapeAttr(uri)}"` : ` xmlns:${prefix}="${escapeAttr(uri)}"`;
    }
    for (const attr of sortedAttrs) {
      out += ` ${attr.name}="${escapeAttr(attr.value)}"`;
    }
    out += ">";

    for (const child of node.children) {
      if (child.kind === "text") out += escapeText(child.value);
      else if (child.kind === "comment") { if (withComments) out += `<!--${child.value}-->`; }
      else out += render(child, nextRendered);
    }
    out += `</${node.name}>`;
    return out;
  }

  return render(root, new Map());
}

/* ---- XMLDSig Verification & Signing ---- */

const SIGNATURE_ALGORITHMS: Record<string, { hash: "sha256" | "sha384" | "sha512"; kind: "rsa" | "ecdsa" }> = {
  "http://www.w3.org/2001/04/xmldsig-more#rsa-sha256": { hash: "sha256", kind: "rsa" },
  "http://www.w3.org/2001/04/xmldsig-more#rsa-sha384": { hash: "sha384", kind: "rsa" },
  "http://www.w3.org/2001/04/xmldsig-more#rsa-sha512": { hash: "sha512", kind: "rsa" },
  "http://www.w3.org/2001/04/xmldsig-more#ecdsa-sha256": { hash: "sha256", kind: "ecdsa" },
  "http://www.w3.org/2001/04/xmldsig-more#ecdsa-sha384": { hash: "sha384", kind: "ecdsa" },
  "http://www.w3.org/2001/04/xmldsig-more#ecdsa-sha512": { hash: "sha512", kind: "ecdsa" },
};

const DIGEST_ALGORITHMS: Record<string, "sha256" | "sha384" | "sha512"> = {
  "http://www.w3.org/2001/04/xmlenc#sha256": "sha256",
  "http://www.w3.org/2001/04/xmlenc#sha384": "sha384",
  "http://www.w3.org/2001/04/xmlenc#sha512": "sha512",
};

function c14nMode(algorithm: string | undefined): { exclusive: boolean; withComments: boolean } | undefined {
  switch (algorithm) {
    case EXC_C14N_NS: return { exclusive: true, withComments: false };
    case EXC_C14N_WITH_COMMENTS: return { exclusive: true, withComments: true };
    case INC_C14N_NS: return { exclusive: false, withComments: false };
    case INC_C14N_WITH_COMMENTS: return { exclusive: false, withComments: true };
    default: return undefined;
  }
}

function inclusivePrefixesOf(element: XmlElement): Set<string> {
  const inc = childElements(element, "InclusiveNamespaces", EXC_C14N_NS)[0];
  const raw = inc ? attrValue(inc, "PrefixList") : undefined;
  return new Set((raw ?? "").split(/\s+/).map((entry) => entry.trim()).filter(Boolean));
}

/**
 * Verifies an enveloped XMLDSig `<ds:Signature>` that is a direct child of `target` using `publicKey`.
 * Throws `XmlSecurityError` on any cryptographic, structural, or XSW violation.
 * Returns `false` only if `target` has no direct child `<ds:Signature>`.
 */
export function verifyEnvelopedSignature(documentRoot: XmlElement, target: XmlElement, publicKey: KeyObject): boolean {
  const signatures = childElements(target, "Signature", XMLDSIG_NS);
  if (signatures.length === 0) return false;
  if (signatures.length > 1) {
    throw new XmlSecurityError("invalid_signature", "Element carries multiple XML signatures.");
  }
  const signature = signatures[0];
  const signedInfos = childElements(signature, "SignedInfo", XMLDSIG_NS);
  const signatureValues = childElements(signature, "SignatureValue", XMLDSIG_NS);
  if (signedInfos.length !== 1 || signatureValues.length !== 1) {
    throw new XmlSecurityError("invalid_signature", "XML signature must contain exactly one SignedInfo and SignatureValue.");
  }
  const signedInfo = signedInfos[0];
  const c14nEls = childElements(signedInfo, "CanonicalizationMethod", XMLDSIG_NS);
  const sigMethodEls = childElements(signedInfo, "SignatureMethod", XMLDSIG_NS);
  const references = childElements(signedInfo, "Reference", XMLDSIG_NS);
  if (c14nEls.length !== 1 || sigMethodEls.length !== 1) {
    throw new XmlSecurityError("invalid_signature", "SignedInfo must contain exactly one CanonicalizationMethod and one SignatureMethod.");
  }
  const c14nEl = c14nEls[0];
  const sigMethodEl = sigMethodEls[0];

  const signedInfoC14n = c14nMode(attrValue(c14nEl, "Algorithm"));
  if (!signedInfoC14n) {
    throw new XmlSecurityError("invalid_signature", "Unsupported XML canonicalization method on SignedInfo.");
  }
  const sigAlg = SIGNATURE_ALGORITHMS[attrValue(sigMethodEl, "Algorithm") ?? ""];
  if (!sigAlg) {
    throw new XmlSecurityError("invalid_signature", "Unsupported or weak XML signature algorithm (SHA-256/384/512 RSA or ECDSA required).");
  }
  if (references.length !== 1) {
    throw new XmlSecurityError("invalid_signature", "XML signature must contain exactly one Reference.");
  }

  const reference = references[0];
  const uri = attrValue(reference, "URI");
  const targetId = attrValue(target, "ID");
  if (!targetId || !uri || uri !== `#${targetId}`) {
    throw new XmlSecurityError("xsw_rejected", "XML signature Reference URI does not match the signed element's ID.");
  }
  // Defeat duplicate-ID XML Signature Wrapping: ensure no other element anywhere carries this ID.
  const matchingIds = findAllElements(documentRoot, (node) =>
    node.attributes.some((attr) => (attr.localName === "ID" || attr.localName === "Id" || attr.localName === "id") && attr.value === targetId));
  if (matchingIds.length !== 1 || matchingIds[0] !== target) {
    throw new XmlSecurityError("xsw_rejected", "Duplicate or ambiguous XML ID attribute detected.");
  }

  const transformsEl = childElements(reference, "Transforms", XMLDSIG_NS)[0];
  const transforms = transformsEl ? childElements(transformsEl, "Transform", XMLDSIG_NS) : [];
  let hasEnveloped = false;
  let refC14n: { exclusive: boolean; withComments: boolean } = { exclusive: true, withComments: false };
  let refInclusive = new Set<string>();
  for (const transform of transforms) {
    const alg = attrValue(transform, "Algorithm");
    if (alg === ENVELOPED_SIG_TRANSFORM) {
      hasEnveloped = true;
    } else {
      const mode = c14nMode(alg);
      if (!mode) throw new XmlSecurityError("invalid_signature", `Unsupported XMLDSig transform: ${alg ?? "(missing)"}`);
      refC14n = mode;
      refInclusive = inclusivePrefixesOf(transform);
    }
  }
  if (!hasEnveloped) {
    throw new XmlSecurityError("invalid_signature", "Enveloped signature transform is required.");
  }

  const digestMethodEls = childElements(reference, "DigestMethod", XMLDSIG_NS);
  const digestValueEls = childElements(reference, "DigestValue", XMLDSIG_NS);
  if (digestMethodEls.length !== 1 || digestValueEls.length !== 1) {
    throw new XmlSecurityError("invalid_signature", "XML signature Reference must contain exactly one DigestMethod and one DigestValue.");
  }
  const digestMethodEl = digestMethodEls[0];
  const digestValueEl = digestValueEls[0];
  const digestAlg = DIGEST_ALGORITHMS[attrValue(digestMethodEl, "Algorithm") ?? ""];
  if (!digestAlg) {
    throw new XmlSecurityError("invalid_signature", "Unsupported or weak XML digest algorithm (SHA-256/384/512 required).");
  }

  // Step 1: Verify Reference Digest over the exact target element (excluding this <ds:Signature>).
  const canonicalTarget = canonicalize(target, { ...refC14n, inclusivePrefixes: refInclusive, exclude: signature });
  const computedDigest = createHash(digestAlg).update(canonicalTarget, "utf8").digest();
  const claimedDigest = Buffer.from(textContent(digestValueEl).replace(/\s+/g, ""), "base64");
  if (claimedDigest.length !== computedDigest.length || !timingSafeEqual(computedDigest, claimedDigest)) {
    throw new XmlSecurityError("invalid_signature", "XML reference digest verification failed.");
  }

  // Step 2: Verify SignatureValue over canonicalized <ds:SignedInfo> using ONLY the configured IdP public key.
  const canonicalSignedInfo = canonicalize(signedInfo, {
    ...signedInfoC14n,
    inclusivePrefixes: c14nEl ? inclusivePrefixesOf(c14nEl) : new Set(),
  });
  const sigBytes = Buffer.from(textContent(signatureValues[0]).replace(/\s+/g, ""), "base64");
  const keyArg = sigAlg.kind === "ecdsa" ? { key: publicKey, dsaEncoding: "ieee-p1363" as const } : publicKey;
  let valid = false;
  try {
    valid = verify(sigAlg.hash, Buffer.from(canonicalSignedInfo, "utf8"), keyArg, sigBytes);
  } catch {
    valid = false;
  }
  if (!valid) {
    throw new XmlSecurityError("invalid_signature", "XML cryptographic signature verification failed.");
  }
  return true;
}

/**
 * Generates an enveloped XMLDSig `<ds:Signature>` block for `elementXml` (using exc-c14n + SHA-256)
 * and inserts it immediately after the opening tag (or after `<saml:Issuer>`) of the root element in `elementXml`.
 * Used by tests and the stand-in SAML 2.0 IdP to produce real standards-compliant signed XML.
 */
export function signEnvelopedXml(
  elementXml: string,
  privateKey: KeyObject,
  options: { algorithm?: "rsa-sha256" | "ecdsa-sha256"; certificateBody?: string } = {},
): string {
  const algorithm = options.algorithm ?? "rsa-sha256";
  const parsed = parseXml(elementXml);
  const id = attrValue(parsed, "ID");
  if (!id) throw new Error("Cannot sign XML element without an ID attribute.");

  const canonicalElement = canonicalize(parsed, { exclusive: true });
  const digest = createHash("sha256").update(canonicalElement, "utf8").digest("base64");
  const sigMethodUri = `http://www.w3.org/2001/04/xmldsig-more#${algorithm}`;

  const signedInfoXml = `<ds:SignedInfo xmlns:ds="${XMLDSIG_NS}">`
    + `<ds:CanonicalizationMethod Algorithm="${EXC_C14N_NS}"></ds:CanonicalizationMethod>`
    + `<ds:SignatureMethod Algorithm="${sigMethodUri}"></ds:SignatureMethod>`
    + `<ds:Reference URI="#${id}">`
    + `<ds:Transforms>`
    + `<ds:Transform Algorithm="${ENVELOPED_SIG_TRANSFORM}"></ds:Transform>`
    + `<ds:Transform Algorithm="${EXC_C14N_NS}"></ds:Transform>`
    + `</ds:Transforms>`
    + `<ds:DigestMethod Algorithm="http://www.w3.org/2001/04/xmlenc#sha256"></ds:DigestMethod>`
    + `<ds:DigestValue>${digest}</ds:DigestValue>`
    + `</ds:Reference>`
    + `</ds:SignedInfo>`;

  const canonicalSignedInfo = canonicalize(parseXml(signedInfoXml), { exclusive: true });
  const keyArg = algorithm === "ecdsa-sha256" ? { key: privateKey, dsaEncoding: "ieee-p1363" as const } : privateKey;
  const signatureValue = sign("sha256", Buffer.from(canonicalSignedInfo, "utf8"), keyArg).toString("base64");
  const keyInfo = options.certificateBody
    ? `<ds:KeyInfo><ds:X509Data><ds:X509Certificate>${options.certificateBody}</ds:X509Certificate></ds:X509Data></ds:KeyInfo>`
    : "";
  const signatureXml = `<ds:Signature xmlns:ds="${XMLDSIG_NS}">${signedInfoXml}<ds:SignatureValue>${signatureValue}</ds:SignatureValue>${keyInfo}</ds:Signature>`;

  // Insert right after </saml:Issuer> if present as direct child, else right after the opening tag.
  const issuerClose = elementXml.indexOf("</saml:Issuer>");
  const insertAt = issuerClose !== -1 ? issuerClose + "</saml:Issuer>".length : elementXml.indexOf(">") + 1;
  return elementXml.slice(0, insertAt) + signatureXml + elementXml.slice(insertAt);
}
