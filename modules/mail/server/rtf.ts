/*
 * The body Outlook keeps as compressed RTF (PidTagRtfCompressed), for an .msg that keeps no other (E4; MAIL-040):
 * decompressed by [MS-OXRTFCP] (the LZFu format with its CRC), then read by [MS-OXRTFEX]: the HTML or the text a mail
 * program encapsulated in the RTF when it is marked so (\fromhtml1, \fromtext), otherwise the RTF's own runs of text.
 *
 * The bytes are the sender's and are not trusted. Everything here is bounded by the input: the output is at most the
 * size the stream declares and never more than RTF_LIMIT, groups nest at most NESTING deep, and a stream whose CRC is
 * wrong is refused before it is decompressed. It runs in the .msg worker (msg-worker.ts), within its time and heap.
 * Nothing the RTF names outside itself (a picture, an object, a link's field instruction) is followed or kept: the HTML
 * that comes out is cleaned by html.ts as any message's is.
 */

/** Why a compressed RTF body could not be read: said to the reader of the mail as it is. */
export class RtfError extends Error {}

/** The most a decompressed body may hold: well beyond any message's text, well within the worker's heap. */
export const RTF_LIMIT = 32 * 1024 * 1024;
/** How deep groups may nest: RTF written by mail programs nests a few levels; a deeper file is made to exhaust a reader. */
const NESTING = 256;

// [MS-OXRTFCP] 2.1.3.1: the header's COMPTYPE, "LZFu" compressed and "MELA" not.
const COMPRESSED = 0x75465a4c;
const UNCOMPRESSED = 0x414c454d;
/** [MS-OXRTFCP] 2.1.2.1: the dictionary every compressed stream starts from (207 bytes). */
const INITIAL = "{\\rtf1\\ansi\\mac\\deff0\\deftab720{\\fonttbl;}{\\f0\\fnil \\froman \\fswiss \\fmodern \\fscript \\fdecor MS Sans SerifSymbolArialTimes New RomanCourier"
  + "{\\colortbl\\red0\\green0\\blue0\r\n\\par \\pard\\plain\\f0\\fs20\\b\\i\\u\\tab\\tx";

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    table[index] = value >>> 0;
  }
  return table;
})();
/** [MS-OXRTFCP] 2.1.3.2: the CRC-32 of the compressed data, started at 0 and not inverted at the end. */
export function rtfCrc(bytes: Uint8Array) {
  let crc = 0;
  for (const byte of bytes) crc = (CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8)) >>> 0;
  return crc >>> 0;
}

/** Decompresses a PidTagRtfCompressed stream into the RTF it holds, or says why it cannot. */
export function decompressRtf(stream: Uint8Array, limit = RTF_LIMIT): Uint8Array {
  if (stream.byteLength < 16) throw new RtfError("its body, kept as compressed RTF, is shorter than its header.");
  const view = new DataView(stream.buffer, stream.byteOffset, stream.byteLength);
  const compressedSize = view.getUint32(0, true), rawSize = view.getUint32(4, true), type = view.getUint32(8, true), crc = view.getUint32(12, true);
  // COMPSIZE counts what follows it: the rest of the header and the data.
  if (compressedSize < 12 || compressedSize + 4 > stream.byteLength) throw new RtfError("its body, kept as compressed RTF, says it holds more than it does.");
  if (rawSize > limit) throw new RtfError("its body, kept as compressed RTF, is larger than the workspace reads.");
  const data = stream.subarray(16, compressedSize + 4);
  if (type === UNCOMPRESSED) {
    if (rawSize > data.byteLength) throw new RtfError("its body, kept as RTF, says it holds more than it does.");
    return data.slice(0, rawSize);
  }
  if (type !== COMPRESSED) throw new RtfError("its body is kept in a form of RTF the workspace does not read.");
  if (rtfCrc(data) !== crc) throw new RtfError("its body, kept as compressed RTF, is damaged: its checksum does not match.");

  const dictionary = new Uint8Array(4096);
  for (let index = 0; index < INITIAL.length; index += 1) dictionary[index] = INITIAL.charCodeAt(index);
  let write = INITIAL.length;
  const out = new Uint8Array(rawSize);
  let size = 0;
  let at = 0;
  const put = (byte: number) => {
    dictionary[write] = byte;
    write = (write + 1) & 0xfff;
    if (size < rawSize) out[size++] = byte;
  };
  while (at < data.byteLength && size < rawSize) {
    const control = data[at++];
    for (let bit = 0; bit < 8 && at < data.byteLength; bit += 1) {
      if (!(control & (1 << bit))) { put(data[at++]); continue; }
      if (at + 1 >= data.byteLength) throw new RtfError("its body, kept as compressed RTF, ends in the middle of a reference.");
      const high = data[at++], low = data[at++];
      const offset = (high << 4) | (low >> 4);
      // A reference to where the next byte would be written ends the stream (2.1.3.1.4).
      if (offset === write) return out.slice(0, size);
      const length = (low & 0x0f) + 2;
      // Read one byte at a time, so a reference that runs past the write position repeats what it just wrote (4.2).
      for (let step = 0; step < length; step += 1) put(dictionary[(offset + step) & 0xfff]);
    }
  }
  return out.slice(0, size);
}

// --- Reading the RTF ([MS-OXRTFEX]; the RTF specification 1.9.1) ------------------------------------------------------

/** The body an RTF gives: the HTML or text it encapsulates, or its own text. */
export interface RtfBody { kind: "html" | "text"; content: string }

/** Windows code pages as TextDecoder names them. */
const NAMED: Record<number, string> = {
  65001: "utf-8", 1200: "utf-16le", 20127: "us-ascii", 932: "shift_jis", 936: "gbk", 54936: "gb18030", 949: "euc-kr", 950: "big5", 10000: "macintosh",
  51932: "euc-jp", 50220: "iso-2022-jp", 20866: "koi8-r", 21866: "koi8-u", 28591: "iso-8859-1", 28592: "iso-8859-2", 28595: "iso-8859-5", 28597: "iso-8859-7", 28599: "iso-8859-9", 28605: "iso-8859-15",
  866: "ibm866",
};
const decoders = new Map<string, { decode(bytes: Uint8Array): string }>();
/** The decoder of a Windows code page; one the platform does not know reads as `fallback` (UTF-8 for no page at all). */
export function decoderOf(codepage: number | undefined, fallback = "utf-8") {
  const key = `${codepage ?? ""}:${fallback}`;
  let found = decoders.get(key);
  if (!found) {
    const page = codepage ?? 65001;
    const label = NAMED[page] ?? (page === 874 || (page >= 1250 && page <= 1258) ? `windows-${page}` : fallback);
    try { found = new TextDecoder(label); } catch { found = new TextDecoder(fallback); }
    decoders.set(key, found);
  }
  return found;
}
/** A font's \fcharset as its Windows code page. */
const CHARSETS: Record<number, number> = {
  0: 1252, 2: 1252, 77: 10000, 128: 932, 129: 949, 130: 1361, 134: 936, 136: 950, 161: 1253, 162: 1254, 163: 1258, 177: 1255, 178: 1256, 186: 1257, 204: 1251, 222: 874, 238: 1250, 254: 437, 255: 850,
};
/** Destinations that draw nothing: their groups are skipped whole. The font table is read for its code pages. */
const HIDDEN = new Set([
  "colortbl", "stylesheet", "info", "pict", "object", "header", "headerl", "headerr", "headerf", "footer", "footerl", "footerr", "footerf", "footnote", "listtable", "listoverridetable",
  "revtbl", "rsidtbl", "xmlnstbl", "themedata", "colorschememapping", "datastore", "latentstyles", "generator", "fldinst", "bkmkstart", "bkmkend", "nonshppict", "shpinst", "filetbl",
  "pgdsctbl", "private", "userprops", "docvar", "mmathPr", "listtext", "atnid", "atnauthor", "annotation", "template",
]);
/** Control words that stand for a character. */
const SYMBOLS: Record<string, string> = {
  emdash: "—", endash: "–", emspace: " ", enspace: " ", qmspace: " ", bullet: "•",
  lquote: "‘", rquote: "’", ldblquote: "“", rdblquote: "”", zwj: "‍", zwnj: "‌", ltrmark: "‎", rtlmark: "‏",
};

interface Group {
  /** Skipped whole: a destination that draws nothing. */
  skip: boolean;
  /** The font table, read for each font's code page. */
  fonts: boolean;
  /** An HTMLTAG destination: its content is the encapsulated HTML. */
  tag: boolean;
  /** Suppressed by \htmlrtf: RTF that only an RTF reader draws. */
  suppressed: boolean;
  /** The current font's code page, and the font a font table entry is about. */
  codepage?: number;
  font?: number;
  /** How many characters stand in for each \u (\uc). */
  uc: number;
  /** Whether the next control word names the group's destination, and whether it was marked ignorable (\*). */
  first: boolean;
  star: boolean;
}

/**
 * Reads RTF into the body it carries ([MS-OXRTFEX] 2.2): with \fromhtml1, the HTML of its HTMLTAG groups and of the text
 * outside \htmlrtf; with \fromtext, the text outside \htmlrtf; otherwise its text runs, without any formatting.
 */
export function rtfBody(rtf: Uint8Array, limit = RTF_LIMIT): RtfBody {
  const head = Buffer.from(rtf.subarray(0, 4096)).toString("latin1");
  if (!/^\s*\{\\rtf/.test(head)) throw new RtfError("its body is not RTF.");
  const kind: "html" | "text" = /\\fromhtml1(?![0-9])/.test(head) ? "html" : "text";
  const encapsulated = kind === "html" || /\\fromtext(?![a-z0-9])/.test(head);

  let ansi = 1252;
  const fonts = new Map<number, number>();
  const parts: string[] = [];
  let length = 0;
  let pending: number[] = [];
  let pendingPage = ansi;
  const flush = () => {
    if (!pending.length) return;
    const text = decoderOf(pendingPage, "windows-1252").decode(Uint8Array.from(pending));
    pending = [];
    parts.push(text);
    length += text.length;
  };
  const emit = (text: string) => {
    flush();
    parts.push(text);
    length += text.length;
    if (length > limit) throw new RtfError("its body is larger than the workspace reads.");
  };
  const emitByte = (byte: number, page: number) => {
    if (pending.length && page !== pendingPage) flush();
    pendingPage = page;
    pending.push(byte);
    if (pending.length >= 4096) flush();
    if (length + pending.length > limit) throw new RtfError("its body is larger than the workspace reads.");
  };

  const stack: Group[] = [];
  let group: Group = { skip: false, fonts: false, tag: false, suppressed: false, uc: 1, first: false, star: false };
  /** Characters still to skip after a \u: the stand-ins for readers without Unicode. */
  let skipping = 0;
  const visible = () => !group.skip && !group.fonts && (!encapsulated || group.tag || !group.suppressed);
  const pageNow = () => group.tag ? ansi : group.codepage ?? ansi;
  const text = (value: string) => { if (visible()) emit(value); };

  let at = 0;
  const end = rtf.byteLength;
  while (at < end) {
    const byte = rtf[at];
    if (byte === 0x7b) { // {
      if (stack.length >= NESTING) throw new RtfError("its body nests deeper than a message does.");
      stack.push(group);
      group = { ...group, first: true, star: false };
      skipping = 0;
      at += 1;
      continue;
    }
    if (byte === 0x7d) { // }
      if (group.fonts && group.font !== undefined && group.codepage !== undefined) fonts.set(group.font, group.codepage);
      const inner = group;
      group = stack.pop() ?? group;
      // A font's own group inside the table ends its entry; the table keeps reading the next one.
      if (inner.fonts && !group.fonts) group.codepage = group.font !== undefined ? fonts.get(group.font) ?? group.codepage : group.codepage;
      skipping = 0;
      at += 1;
      continue;
    }
    if (byte === 0x0d || byte === 0x0a) { at += 1; continue; }
    if (byte !== 0x5c) { // text
      at += 1;
      if (skipping > 0) { skipping -= 1; continue; }
      group.first = false;
      if (visible()) emitByte(byte, pageNow());
      continue;
    }
    // A control word or symbol.
    const next = rtf[at + 1];
    if (next === undefined) break;
    if (next === 0x27) { // \'hh
      const hex = Buffer.from(rtf.subarray(at + 2, at + 4)).toString("latin1");
      at += 4;
      if (!/^[0-9a-f]{2}$/i.test(hex)) continue;
      if (skipping > 0) { skipping -= 1; continue; }
      group.first = false;
      if (visible()) emitByte(Number.parseInt(hex, 16), pageNow());
      continue;
    }
    if (!((next >= 0x61 && next <= 0x7a) || (next >= 0x41 && next <= 0x5a))) {
      at += 2;
      if (next === 0x2a) { group.star = true; continue; } // \*
      if (skipping > 0) { skipping -= 1; continue; }
      group.first = false;
      if (next === 0x7b || next === 0x7d || next === 0x5c) { if (visible()) emitByte(next, pageNow()); continue; }
      if (next === 0x7e) text(" "); // \~
      else if (next === 0x5f) text("‑"); // \_
      else if ((next === 0x0d || next === 0x0a) && !group.tag) text("\r\n"); // a line break after a backslash is \par
      continue;
    }
    // \word, an optional signed number, and a space that only ends it.
    let cursor = at + 1;
    while (cursor < end && cursor - at <= 32 && ((rtf[cursor] >= 0x61 && rtf[cursor] <= 0x7a) || (rtf[cursor] >= 0x41 && rtf[cursor] <= 0x5a))) cursor += 1;
    const word = Buffer.from(rtf.subarray(at + 1, cursor)).toString("latin1");
    let digits = "";
    if (rtf[cursor] === 0x2d || (rtf[cursor] >= 0x30 && rtf[cursor] <= 0x39)) {
      const start = cursor;
      cursor += 1;
      while (cursor < end && cursor - start <= 10 && rtf[cursor] >= 0x30 && rtf[cursor] <= 0x39) cursor += 1;
      digits = Buffer.from(rtf.subarray(start, cursor)).toString("latin1");
    }
    if (rtf[cursor] === 0x20) cursor += 1;
    at = cursor;
    const parameter = digits && digits !== "-" ? Number.parseInt(digits, 10) : undefined;

    if (word === "bin") { // binary data: skipped as bytes, since it may hold braces
      at += Math.max(0, Math.min(parameter ?? 0, end - at));
      continue;
    }
    if (group.first) {
      group.first = false;
      if (word === "htmltag" && kind === "html") { group.tag = true; continue; }
      if (word === "fonttbl") { group.fonts = true; continue; }
      if (group.star || HIDDEN.has(word)) { group.skip = true; continue; }
    }
    if (group.skip) continue;
    if (group.fonts) {
      if (word === "f" && parameter !== undefined) group.font = parameter;
      else if (word === "fcharset" && parameter !== undefined && CHARSETS[parameter]) group.codepage = CHARSETS[parameter];
      else if (word === "cpg" && parameter !== undefined && parameter > 0) group.codepage = parameter;
      continue;
    }
    if (word === "u" && parameter !== undefined) {
      if (skipping > 0) skipping = 0;
      if (visible()) emit(String.fromCharCode(parameter < 0 ? parameter + 65536 : parameter));
      skipping = group.uc;
      continue;
    }
    if (skipping > 0) { skipping -= 1; continue; }
    switch (word) {
      case "ansicpg": if (parameter && parameter > 0) ansi = parameter; break;
      case "uc": group.uc = Math.max(0, Math.min(parameter ?? 1, 10)); break;
      // The current font, tracked even where \htmlrtf suppresses the rest ([MS-OXRTFEX] 2.2.1).
      case "f": if (parameter !== undefined && !group.tag) group.codepage = fonts.get(parameter) ?? group.codepage; break;
      case "htmlrtf": if (!group.tag) group.suppressed = parameter !== 0; break;
      // Inside an HTMLTAG group only characters are taken; outside it, breaks and tabs as the specification says.
      case "par": case "line": if (!group.tag) text("\r\n"); break;
      case "sect": case "page": case "row": if (!group.tag && !encapsulated) text("\r\n"); break;
      case "tab": if (!group.tag) text("\t"); break;
      case "cell": if (!group.tag && !encapsulated) text("\t"); break;
      default: if (SYMBOLS[word]) text(SYMBOLS[word]);
    }
  }
  flush();
  const content = parts.join("");
  return { kind, content: kind === "html" ? content : content.replace(/\r\n?/g, "\n").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim() };
}

/** The body of a PidTagRtfCompressed stream: decompressed, then read. */
export const bodyOfCompressedRtf = (stream: Uint8Array): RtfBody => rtfBody(decompressRtf(stream));
