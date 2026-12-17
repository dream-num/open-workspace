import { randomBytes } from "node:crypto";
import type { MailAttachment, OutgoingDraft } from "@open-workspace/mail-contracts";
import { textOfHtml } from "./text.ts";

/*
 * Internet messages as text (E3; RFC 5322, RFC 2045 to RFC 2047, RFC 2231): written for the providers that take a whole
 * message (Gmail's API, SMTP), and read for those that give one (Gmail's raw format, IMAP). Only what Web Mail needs:
 * the headers it shows, the first text, the files with their names, nothing of HTML but its text (MAIL-060).
 */

const CRLF = "\r\n";

/** A header value in ASCII: as it is when it is, as an RFC 2047 encoded word in UTF-8 when it is not. */
export function encodeWord(value: string): string {
  // eslint-disable-next-line no-control-regex
  if (/^[\x20-\x7e]*$/.test(value)) return value;
  return `=?UTF-8?B?${Buffer.from(value, "utf8").toString("base64")}?=`;
}

/** Formats a mailbox address with an optional RFC 5322 display name for From/Reply-To headers. */
export function formatAddress(address: string, name?: string): string {
  const cleanName = name?.replace(/[\r\n\u0000]/g, " ").trim();
  if (!cleanName) return address;
  // eslint-disable-next-line no-control-regex
  if (!/^[\x20-\x7e]*$/.test(cleanName)) return `${encodeWord(cleanName)} <${address}>`;
  if (/^[A-Za-z0-9 !#$%&'*+\-/=?^_`{|}~]+$/.test(cleanName)) return `${cleanName} <${address}>`;
  return `"${cleanName.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}" <${address}>`;
}

/** Base64 in lines of 76 characters, as RFC 2045 asks. */
const base64Lines = (bytes: Uint8Array) => (Buffer.from(bytes).toString("base64").match(/.{1,76}/g) ?? [""]).join(CRLF);

/** A file name for a header: quoted when ASCII, an RFC 2231 value in UTF-8 when it is not. */
function fileParameter(name: string) {
  const clean = name.replace(/[\r\n"\\]/g, "_");
  // eslint-disable-next-line no-control-regex
  return /^[\x20-\x7e]*$/.test(clean) ? `filename="${clean}"` : `filename*=UTF-8''${encodeURIComponent(clean)}`;
}

const RESERVED_MIME_HEADERS = new Set([
  "from", "sender", "to", "cc", "bcc", "subject", "date", "message-id", "in-reply-to", "references", "mime-version",
  "content-type", "content-transfer-encoding", "content-disposition",
]);

/**
 * Writes a message as the bytes a provider takes. `bcc` is written only where asked, for a provider that reads it to
 * deliver and takes it off (Gmail); a message given to SMTP never carries it.
 */
export function writeMessage(message: OutgoingDraft, files: { name: string; type: string; bytes: Uint8Array }[], options: { bcc?: boolean; date?: Date; sender?: string } = {}): Buffer {
  const visible = message.visibleRecipients ?? message;
  const extraHeaders: string[] = [];
  if (message.headers) {
    for (const [name, value] of Object.entries(message.headers)) {
      if (!/^[A-Za-z][A-Za-z0-9-]{0,63}$/.test(name)) continue;
      if (RESERVED_MIME_HEADERS.has(name.toLowerCase())) continue;
      const cleanValue = String(value).replace(/[\r\n\u0000]/g, " ").trim();
      if (!cleanValue) continue;
      extraHeaders.push(`${name}: ${encodeWord(cleanValue)}`);
    }
  }
  const headers = [
    `From: ${message.from}`,
    // Who really sent it, where it is not the From's owner: a delegate in Gmail (RFC 5322, 3.6.2).
    ...(options.sender && options.sender !== message.from ? [`Sender: ${options.sender}`] : []),
    ...(visible.to.length ? [`To: ${visible.to.join(", ")}`] : []),
    ...(visible.cc?.length ? [`Cc: ${visible.cc.join(", ")}`] : []),
    ...(options.bcc && message.bcc?.length ? [`Bcc: ${message.bcc.join(", ")}`] : []),
    `Subject: ${encodeWord(message.subject)}`,
    `Date: ${(options.date ?? new Date()).toUTCString().replace("GMT", "+0000")}`,
    `Message-ID: <${message.messageId.replace(/^<|>$/g, "")}>`,
    ...(message.inReplyTo ? [`In-Reply-To: <${message.inReplyTo.replace(/^<|>$/g, "")}>`] : []),
    ...(message.references?.length ? [`References: ${message.references.map((entry) => `<${entry.replace(/^<|>$/g, "")}>`).join(" ")}`] : []),
    ...(message.aiGenerated ? ["X-Open-Workspace-AI-Generated: true"] : []),
    ...extraHeaders,
    "MIME-Version: 1.0",
  ];
  const text = [`Content-Type: text/plain; charset=UTF-8`, "Content-Transfer-Encoding: base64", "", base64Lines(Buffer.from(message.text, "utf8"))].join(CRLF);
  const html = message.html?.trim()
    ? [`Content-Type: text/html; charset=UTF-8`, "Content-Transfer-Encoding: base64", "", base64Lines(Buffer.from(message.html, "utf8"))].join(CRLF)
    : undefined;
  const bodyPart = html
    ? (() => {
        const alt = `ow-alt-${randomBytes(12).toString("hex")}`;
        return [
          `Content-Type: multipart/alternative; boundary="${alt}"`, "",
          `--${alt}${CRLF}${text}`,
          `--${alt}${CRLF}${html}`,
          `--${alt}--`,
        ].join(CRLF);
      })()
    : text;
  // A message with no files carries its text (or multipart/alternative) directly under its message headers.
  if (!files.length) return Buffer.from([...headers, bodyPart].join(CRLF) + CRLF);
  const boundary = `ow-${randomBytes(12).toString("hex")}`;
  const parts = [bodyPart, ...files.map((file) => [
    `Content-Type: ${file.type.replace(/[\r\n;]/g, "") || "application/octet-stream"}`, "Content-Transfer-Encoding: base64",
    `Content-Disposition: attachment; ${fileParameter(file.name)}`, "", base64Lines(file.bytes),
  ].join(CRLF))];
  return Buffer.from([...headers, `Content-Type: multipart/mixed; boundary="${boundary}"`, "", ...parts.map((part) => `--${boundary}${CRLF}${part}`), `--${boundary}--`, ""].join(CRLF));
}

/** A message as read: its headers, its text and its files, each file with its place among the parts. */
export interface ParsedMessage {
  headers: Map<string, string[]>;
  header(name: string): string | undefined;
  text: string;
  /** E4: the HTML part as it is, for the service to clean (html.ts); the text above is taken from it when there is no text part. */
  html?: string;
  /** Its files; a picture its HTML shows by Content-ID is `inline` and carries its `cid`. */
  attachments: (MailAttachment & { part: string; bytes: Uint8Array })[];
}

/** Decodes RFC 2047 encoded words in a header, in any charset TextDecoder knows. */
export function decodeWords(value: string): string {
  return value.replace(/=\?([^?]+)\?([bBqQ])\?([^?]*)\?=(\s+(?==\?))?/g, (_whole, charset: string, kind: string, data: string) => {
    const bytes = kind.toUpperCase() === "B" ? Buffer.from(data, "base64")
      : Buffer.from(data.replace(/_/g, " ").replace(/=([0-9a-f]{2})/gi, (_hex, code: string) => String.fromCharCode(Number.parseInt(code, 16))), "latin1");
    return decodeCharset(bytes, charset.split("*")[0]);
  });
}

function decodeCharset(bytes: Uint8Array, charset = "utf-8") {
  try { return new TextDecoder(charset.trim().toLowerCase() || "utf-8").decode(bytes); } catch { return new TextDecoder("utf-8").decode(bytes); }
}

/** A structured header's value and its parameters, such as Content-Type's charset and Content-Disposition's file name. */
function parameters(value: string): { value: string; params: Map<string, string> } {
  const [head = "", ...rest] = value.match(/(?:[^;"]|"(?:\\.|[^"\\])*")+/g) ?? [];
  const entries: [string, string][] = [];
  for (const piece of rest) {
    const at = piece.indexOf("=");
    if (at < 0) continue;
    const key = piece.slice(0, at).trim();
    let raw = piece.slice(at + 1).trim();
    if (raw.startsWith('"')) raw = raw.slice(1, raw.endsWith('"') ? -1 : undefined).replace(/\\(.)/g, "$1");
    entries.push([key, raw]);
  }
  return { value: head.trim().toLowerCase(), params: decodeMimeParameters(entries) };
}

/** RFC 2231 parameters are identical in a MIME header and an IMAP BODYSTRUCTURE pair list. */
export function decodeMimeParameters(entries: [string, string][]): Map<string, string> {
  const plain = new Map<string, string>();
  const encoded = new Map<string, string>();
  const continued = new Map<string, { index: number; value: string }[]>();
  for (const [name, raw] of entries) {
    const key = name.toLowerCase();
    const split = /^(.+?)\*(\d+)\*?$/.exec(key);
    if (split) {
      const segments = continued.get(split[1]) ?? [];
      segments.push({ index: Number(split[2]), value: raw });
      continued.set(split[1], segments);
    } else if (key.endsWith("*")) encoded.set(key.slice(0, -1), extended(raw));
    else plain.set(key, decodeWords(raw));
  }
  for (const [key, segments] of continued) {
    segments.sort((left, right) => left.index - right.index);
    if (segments.every((segment, index) => segment.index === index)) encoded.set(key, extended(segments.map(segment => segment.value).join("")));
  }
  return new Map([...plain, ...encoded]);
}
function extended(raw: string) {
  const match = /^([^']*)'[^']*'(.*)$/.exec(raw);
  if (!match) return decodeWords(raw);
  try { return decodeCharset(Buffer.from(match[2].replace(/%([0-9a-f]{2})/gi, (_hex, code: string) => String.fromCharCode(Number.parseInt(code, 16))), "latin1"), match[1] || "utf-8"); } catch { return match[2]; }
}

function splitHead(raw: Buffer): { headers: Map<string, string[]>; body: Buffer } {
  const text = raw.toString("latin1");
  let end = text.indexOf("\r\n\r\n");
  let gap = 4;
  if (end < 0) { end = text.indexOf("\n\n"); gap = 2; }
  const head = end < 0 ? text : text.slice(0, end);
  const body = end < 0 ? Buffer.alloc(0) : raw.subarray(end + gap);
  const headers = new Map<string, string[]>();
  for (const line of head.replace(/\r?\n[ \t]+/g, " ").split(/\r?\n/)) {
    const at = line.indexOf(":");
    if (at <= 0) continue;
    const name = line.slice(0, at).trim().toLowerCase();
    // Header text is read as UTF-8 where it is raw (RFC 6532), and its encoded words decoded.
    const value = decodeWords(Buffer.from(line.slice(at + 1).trim(), "latin1").toString("utf8"));
    headers.set(name, [...headers.get(name) ?? [], value]);
  }
  return { headers, body };
}

function decodeBody(body: Buffer, encoding: string | undefined): Buffer {
  switch ((encoding ?? "").trim().toLowerCase()) {
    case "base64": return Buffer.from(body.toString("latin1").replace(/[^A-Za-z0-9+/=]/g, ""), "base64");
    case "quoted-printable": {
      const text = body.toString("latin1").replace(/=\r?\n/g, "");
      return Buffer.from(text.replace(/=([0-9A-Fa-f]{2})/g, (_hex, code: string) => String.fromCharCode(Number.parseInt(code, 16))), "latin1");
    }
    default: return body;
  }
}

export const MAX_MIME_DEPTH = 32;

/** Use the same leaf classification for a provider's list and the message-scoped download. */
export function mimeFileName(type: string, disposition: string | undefined, name: string | undefined): string | undefined {
  if (name) return name;
  if (disposition === "attachment" || (type && !type.startsWith("text/"))) return type === "message/rfc822" ? "message.eml" : "attachment";
  return undefined;
}

/**
 * Reads a message. A message cut short, as a list reads only its start, is read as far as it goes: a part without its
 * end still gives its text.
 */
export function parseMessage(raw: Uint8Array): ParsedMessage {
  const { headers, body } = splitHead(Buffer.from(raw));
  const texts: string[] = [];
  const htmls: string[] = [];
  const attachments: ParsedMessage["attachments"] = [];
  const walk = (partHeaders: Map<string, string[]>, partBody: Buffer, path: string, depth: number) => {
    if (depth >= MAX_MIME_DEPTH) return;
    const type = parameters(partHeaders.get("content-type")?.[0] ?? "text/plain");
    const disposition = parameters(partHeaders.get("content-disposition")?.[0] ?? "");
    if (type.value.startsWith("multipart/")) {
      const boundary = type.params.get("boundary");
      if (!boundary) return;
      const text = partBody.toString("latin1");
      const marker = `--${boundary}`;
      const pieces = text.split(new RegExp(`(?:^|\\r?\\n)${marker.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:--)?[ \\t]*(?:\\r?\\n|$)`));
      pieces.slice(1).forEach((piece, index) => {
        if (!piece.trim()) return;
        const inner = splitHead(Buffer.from(piece, "latin1"));
        walk(inner.headers, inner.body, path ? `${path}.${index + 1}` : String(index + 1), depth + 1);
      });
      return;
    }
    const name = mimeFileName(type.value, disposition.value, disposition.params.get("filename") ?? type.params.get("name"));
    const decoded = decodeBody(partBody, partHeaders.get("content-transfer-encoding")?.[0]);
    const cid = partHeaders.get("content-id")?.[0]?.trim().replace(/^<|>$/g, "");
    if (name) {
      const inline = disposition.value !== "attachment" && Boolean(cid);
      attachments.push({
        part: path || "1", blobId: path || "1", name, type: type.value || "application/octet-stream",
        size: decoded.byteLength, bytes: new Uint8Array(decoded), ...(cid ? { cid } : {}), ...(inline ? { inline: true } : {}),
      });
      return;
    }
    if (type.value === "text/html") htmls.push(decodeCharset(decoded, type.params.get("charset")));
    else if (type.value.startsWith("text/") || !type.value) texts.push(decodeCharset(decoded, type.params.get("charset")));
  };
  walk(headers, body, "", 0);
  const text = texts.length ? texts.join("\n").replace(/\r\n/g, "\n").trim() : htmls.length ? textOfHtml(htmls.join("\n")) : "";
  return { headers, header: (name) => headers.get(name.toLowerCase())?.[0], text, ...(htmls.length ? { html: htmls.join("\n") } : {}), attachments };
}

/** The addresses of a header such as To, in lower case: `Name <a@b>` and bare `a@b` alike. */
export function addressesOf(value: string | undefined): string[] {
  if (!value) return [];
  const found: string[] = [];
  for (const match of value.matchAll(/<([^<>\s]+@[^<>\s]+)>|([^\s<>,;:"]+@[^\s<>,;:"]+)/g)) found.push((match[1] ?? match[2]).toLowerCase());
  return [...new Set(found)];
}

/** Message-IDs as a header lists them, without their angle brackets. */
export const messageIdsOf = (value: string | undefined) => [...(value ?? "").matchAll(/<([^<>]+)>/g)].map((match) => match[1]);

/** The start of a text, as a list shows it. */
export const previewOf = (text: string) => text.replace(/\s+/g, " ").trim().slice(0, 200);
