import { inflateSync } from "node:zlib";
import { WorkspaceError } from "@open-workspace/core/errors";
import { MAX_PDF_BYTES, MAX_PDF_CHARS, MAX_PDF_PAGES, type PdfPageText } from "@open-workspace/core/drive-ai";
import type { SourcePassage } from "@open-workspace/core/knowledge";

/*
 * Safe, bounded PDF text extraction for Drive AI (BP32; DRV-BP-001, DRV-BP-002):
 *   - Uses the workspace's PDF_PASSAGES service (Univer PDF engine, which skips redacted pages and hidden layers)
 *     when available.
 *   - Includes a passive, bounded pure-TypeScript fallback parser for standard PDF text operators (`BT..ET`, `Tj`,
 *     `TJ`, literal and hex strings, and bounded FlateDecode streams) for minimal environments and tests.
 *   - Never evaluates PDF JavaScript, Launch actions, XFA, or external references.
 */

export interface PdfPassagesReader {
  read(bytes: Uint8Array): Promise<{ passages: SourcePassage[]; pageCount: number; ocrPages: number[]; redacted?: boolean }>;
}

export interface ExtractedPdf {
  pageCount: number;
  pages: PdfPageText[];
  truncated: boolean;
  redacted?: boolean;
}

const MAX_INFLATE_BYTES = 4 * 1024 * 1024;
const MAX_TOTAL_INFLATE_BYTES = 16 * 1024 * 1024;
const MAX_PDF_STREAMS = 500;
const MAX_DICT_LOOKBACK = 4096;

/** Verifies the `%PDF-` signature within the first 1024 bytes (per PDF spec). */
export function hasPdfHeader(bytes: Uint8Array): boolean {
  const limit = Math.min(bytes.byteLength, 1024);
  const head = Buffer.from(bytes.buffer, bytes.byteOffset, limit).toString("latin1");
  return head.includes("%PDF-");
}

function decodePdfLiteralString(raw: string): string {
  let out = "";
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch !== "\\") {
      out += ch;
      continue;
    }
    i += 1;
    if (i >= raw.length) break;
    const esc = raw[i];
    if (esc === "n") out += "\n";
    else if (esc === "r") out += "\r";
    else if (esc === "t") out += "\t";
    else if (esc === "b") out += "\b";
    else if (esc === "f") out += "\f";
    else if (esc === "(" || esc === ")" || esc === "\\") out += esc;
    else if (esc === "\r" && raw[i + 1] === "\n") { i += 1; }
    else if (esc === "\n" || esc === "\r") { /* line continuation */ }
    else if (esc >= "0" && esc <= "7") {
      let oct = esc;
      if (i + 1 < raw.length && raw[i + 1] >= "0" && raw[i + 1] <= "7") { oct += raw[++i]; }
      if (i + 1 < raw.length && raw[i + 1] >= "0" && raw[i + 1] <= "7") { oct += raw[++i]; }
      out += String.fromCharCode(parseInt(oct, 8) & 0xff);
    } else {
      out += esc;
    }
  }
  return out;
}

function decodePdfHexString(hex: string): string {
  const clean = hex.replace(/\s+/g, "");
  if (!clean) return "";
  const padded = clean.length % 2 === 1 ? `${clean}0` : clean;
  const buf = Buffer.from(padded, "hex");
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    let out = "";
    for (let i = 2; i + 1 < buf.length; i += 2) {
      out += String.fromCharCode((buf[i] << 8) | buf[i + 1]);
    }
    return out;
  }
  return buf.toString("latin1");
}

function isPdfDelimiterOrSpace(code: number): boolean {
  // Whitespace (<= 0x20) or PDF delimiters: ( ) < > [ ] { } / %
  return code <= 32
    || code === 40 || code === 41
    || code === 60 || code === 62
    || code === 91 || code === 93
    || code === 123 || code === 125
    || code === 47 || code === 37;
}

function hasPdfTokenBoundary(text: string, start: number, end: number): boolean {
  const beforeOk = start <= 0 || isPdfDelimiterOrSpace(text.charCodeAt(start - 1));
  const afterOk = end >= text.length || isPdfDelimiterOrSpace(text.charCodeAt(end));
  return beforeOk && afterOk;
}

function skipPdfLiteral(text: string, openIndex: number): number {
  let depth = 1;
  let j = openIndex + 1;
  while (j < text.length && depth > 0) {
    if (text[j] === "\\") { j += 2; continue; }
    if (text[j] === "(") depth += 1;
    else if (text[j] === ")") depth -= 1;
    j += 1;
  }
  return j;
}

function hasTextShowOperator(after: string): boolean {
  return /^(?:Tj|'|")(?=$|[\s()<>[\]{}/%])/.test(after);
}

/** Extracts visible text operators from one decoded PDF content stream in linear time without executing anything. */
function extractOperatorsText(content: string): string {
  const lines: string[] = [];
  let cursor = 0;

  while (cursor < content.length) {
    const btIdx = content.indexOf("BT", cursor);
    if (btIdx === -1) break;
    if (!hasPdfTokenBoundary(content, btIdx, btIdx + 2)) {
      cursor = btIdx + 2;
      continue;
    }

    let etSearch = btIdx + 2;
    let etIdx = -1;
    while (etSearch < content.length) {
      const candidate = content.indexOf("ET", etSearch);
      if (candidate === -1) break;
      if (hasPdfTokenBoundary(content, candidate, candidate + 2)) {
        etIdx = candidate;
        break;
      }
      etSearch = candidate + 2;
    }
    if (etIdx === -1) break;

    const block = content.slice(btIdx + 2, etIdx);
    cursor = etIdx + 2;

    const pieces: string[] = [];
    let i = 0;
    while (i < block.length) {
      const ch = block[i];
      if (ch === "[") {
        // Parse TJ array `[ ... ] TJ` linearly, skipping nested literal strings so `]` inside strings does not close early.
        const arrayPieces: string[] = [];
        let j = i + 1;
        while (j < block.length && block[j] !== "]") {
          const item = block[j];
          if (item === "(") {
            const endLit = skipPdfLiteral(block, j);
            const raw = block.slice(j + 1, Math.max(j + 1, endLit - 1));
            arrayPieces.push(decodePdfLiteralString(raw));
            j = endLit;
            continue;
          }
          if (item === "<" && block[j + 1] !== "<") {
            const endHex = block.indexOf(">", j + 1);
            if (endHex > j + 1) {
              const hex = block.slice(j + 1, endHex);
              if (/^[0-9A-Fa-f\s]+$/.test(hex)) {
                arrayPieces.push(decodePdfHexString(hex));
              }
              j = endHex + 1;
              continue;
            }
          }
          j += 1;
        }
        const afterBracket = j < block.length ? block.slice(j + 1, j + 17).trimStart() : "";
        if (j < block.length && /^TJ(?=$|[\s()<>[\]{}/%])/.test(afterBracket)) {
          pieces.push(...arrayPieces);
        }
        i = j < block.length ? j + 1 : block.length;
        continue;
      }
      if (ch === "(") {
        const j = skipPdfLiteral(block, i);
        const raw = block.slice(i + 1, Math.max(i + 1, j - 1));
        const after = block.slice(j, j + 16).trimStart();
        if (hasTextShowOperator(after)) {
          pieces.push(decodePdfLiteralString(raw));
        }
        i = j;
        continue;
      }
      if (ch === "<" && block[i + 1] !== "<") {
        const end = block.indexOf(">", i + 1);
        if (end > i + 1) {
          const hex = block.slice(i + 1, end);
          const after = block.slice(end + 1, end + 17).trimStart();
          if (/^[0-9A-Fa-f\s]+$/.test(hex) && hasTextShowOperator(after)) {
            pieces.push(decodePdfHexString(hex));
          }
          i = end + 1;
          continue;
        }
      }
      i += 1;
    }
    const text = pieces.join("").replace(/\s+/g, " ").trim();
    if (text) lines.push(text);
  }
  return lines.join("\n").trim();
}

/** Finds the stream dictionary `<< ... >>` immediately preceding `streamIdx` within a bounded 4 KB lookback. */
function findPrecedingStreamDict(source: string, streamIdx: number): string | undefined {
  let end = streamIdx - 1;
  while (end >= 0 && source.charCodeAt(end) <= 32) end -= 1;
  if (end < 1 || source[end] !== ">" || source[end - 1] !== ">") return undefined;

  const lookbackStart = Math.max(0, end - MAX_DICT_LOOKBACK);
  let depth = 1;
  let pos = end - 2;
  while (pos >= lookbackStart) {
    if (pos >= 1 && source[pos] === ">" && source[pos - 1] === ">") {
      depth += 1;
      pos -= 2;
      continue;
    }
    if (pos >= 1 && source[pos] === "<" && source[pos - 1] === "<") {
      depth -= 1;
      if (depth === 0) {
        return source.slice(pos + 1, end - 1);
      }
      pos -= 2;
      continue;
    }
    pos -= 1;
  }
  return undefined;
}

/** Bounded pure-TypeScript fallback PDF text extractor for standard text streams (never runs scripts). */
export function extractPdfTextFallback(bytes: Uint8Array, maxPages = MAX_PDF_PAGES): ExtractedPdf {
  if (!hasPdfHeader(bytes)) {
    throw new WorkspaceError("invalid_input", "This file is not a valid PDF document.");
  }
  const source = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("latin1");
  const pages: PdfPageText[] = [];
  const capPages = Math.max(1, Math.min(MAX_PDF_PAGES, maxPages));
  let totalChars = 0;
  let totalInflatedBytes = 0;
  let streamsInspected = 0;
  let truncated = false;

  // Linear-time `indexOf`-based scanner over PDF stream objects (immune to polynomial regex backtracking).
  let cursor = 0;
  let pageIndex = 0;
  let totalStreamsWithText = 0;

  while (cursor < source.length) {
    const streamIdx = source.indexOf("stream", cursor);
    if (streamIdx === -1) break;

    // Require `stream` to be preceded by whitespace or `>` (never `endstream`) and followed by `\r\n` or `\n`.
    const prevCode = streamIdx > 0 ? source.charCodeAt(streamIdx - 1) : 32;
    const afterStream = streamIdx + 6;
    let dataStart = -1;
    if ((prevCode <= 32 || prevCode === 62) && afterStream < source.length) {
      if (source[afterStream] === "\n") dataStart = afterStream + 1;
      else if (source[afterStream] === "\r" && source[afterStream + 1] === "\n") dataStart = afterStream + 2;
    }
    if (dataStart === -1) {
      cursor = afterStream;
      continue;
    }

    const endIdx = source.indexOf("endstream", dataStart);
    if (endIdx === -1) break;
    cursor = endIdx + 9;

    const dict = findPrecedingStreamDict(source, streamIdx);
    if (dict === undefined) continue;

    streamsInspected += 1;
    if (streamsInspected > MAX_PDF_STREAMS) {
      truncated = true;
      break;
    }

    // Never follow or decode embedded JavaScript or image XObjects.
    if (/\/Subtype\s*\/Image\b/i.test(dict) || /\/S\s*\/JavaScript\b/i.test(dict)) continue;

    let dataEnd = endIdx;
    if (dataEnd > dataStart && source[dataEnd - 1] === "\n") dataEnd -= 1;
    if (dataEnd > dataStart && source[dataEnd - 1] === "\r") dataEnd -= 1;
    const rawStream = source.slice(dataStart, dataEnd);

    let decoded = rawStream;
    if (/\/Filter\s*(?:\[\s*)?\/FlateDecode\b/i.test(dict)) {
      const remainingInflate = MAX_TOTAL_INFLATE_BYTES - totalInflatedBytes;
      if (remainingInflate <= 0) {
        truncated = true;
        break;
      }
      const streamCap = Math.min(MAX_INFLATE_BYTES, remainingInflate);
      try {
        const buf = Buffer.from(rawStream, "latin1");
        const inflated = inflateSync(buf, { maxOutputLength: streamCap });
        totalInflatedBytes += inflated.byteLength;
        decoded = inflated.toString("latin1");
      } catch (err) {
        if (err instanceof RangeError || (err && typeof err === "object" && "code" in err && err.code === "ERR_BUFFER_TOO_LARGE")) {
          totalInflatedBytes += streamCap;
          truncated = true;
          if (totalInflatedBytes >= MAX_TOTAL_INFLATE_BYTES) break;
        }
        continue;
      }
    }

    const text = extractOperatorsText(decoded);
    if (!text) continue;
    totalStreamsWithText += 1;
    if (pageIndex >= capPages) {
      truncated = true;
      break;
    }
    pageIndex += 1;
    if (totalChars + text.length > MAX_PDF_CHARS) {
      const remaining = Math.max(0, MAX_PDF_CHARS - totalChars);
      if (remaining > 0) {
        pages.push({ page: pageIndex, text: text.slice(0, remaining).trim() });
        totalChars += remaining;
      }
      truncated = true;
      break;
    }
    pages.push({ page: pageIndex, text });
    totalChars += text.length;
  }

  // Estimate page count from `/Type /Page` entries when present.
  const pageMarkers = (source.match(/\/Type\s*\/Page\b(?!s)/g) ?? []).length;
  const pageCount = Math.max(pageMarkers, totalStreamsWithText, pages.length);
  if (pageCount > capPages) truncated = true;

  return { pageCount, pages, truncated };
}

/** Extracts bounded per-page text from a raw PDF upload buffer. */
export async function extractPdfPagesFromBytes(
  bytes: Uint8Array,
  pdfPassages: PdfPassagesReader | undefined,
  options: {
    maxPages?: number;
    recognize?: (native: Awaited<ReturnType<PdfPassagesReader["read"]>>) => Promise<SourcePassage[]>;
  } = {},
): Promise<ExtractedPdf> {
  if (bytes.byteLength === 0) {
    throw new WorkspaceError("invalid_input", "This PDF file is empty.");
  }
  if (bytes.byteLength > MAX_PDF_BYTES) {
    throw new WorkspaceError("invalid_input", `PDF files up to ${Math.floor(MAX_PDF_BYTES / (1024 * 1024))} MB can be read by Drive AI.`);
  }
  if (!hasPdfHeader(bytes)) {
    throw new WorkspaceError("invalid_input", "This file is not a valid PDF document.");
  }

  const maxPages = Math.max(1, Math.min(MAX_PDF_PAGES, options.maxPages ?? MAX_PDF_PAGES));

  if (!pdfPassages) return extractPdfTextFallback(bytes, maxPages);
  // Never retry a parsed page through the stream parser. It cannot see the engine's layer and redaction decisions.
  const result = await pdfPassages.read(bytes).catch(() => undefined);
  if (!result) return extractPdfTextFallback(bytes, maxPages);
  const recognized = options.recognize && !result.redacted && result.ocrPages.length
    ? await options.recognize(result) : undefined;
  const byPage = new Map<number, string[]>();
  for (const passage of recognized?.length ? recognized : result.passages) {
    if (passage.anchor.kind !== "page") continue;
    const page = passage.anchor.page;
    if (page < 1) continue;
    const text = passage.text.trim();
    if (!text) continue;
    const list = byPage.get(page);
    if (list) list.push(text);
    else byPage.set(page, [text]);
  }
  const sortedPages = [...byPage.keys()].sort((a, b) => a - b);
  const pages: PdfPageText[] = [];
  let totalChars = 0;
  let truncated = result.pageCount > maxPages;
  for (const page of sortedPages) {
    if (page > maxPages) {
      truncated = true;
      continue;
    }
    const text = byPage.get(page)!.join("\n").trim();
    if (!text) continue;
    if (totalChars + text.length > MAX_PDF_CHARS) {
      const remaining = Math.max(0, MAX_PDF_CHARS - totalChars);
      if (remaining > 0) {
        pages.push({ page, text: text.slice(0, remaining).trim() });
        totalChars += remaining;
      }
      truncated = true;
      break;
    }
    pages.push({ page, text });
    totalChars += text.length;
  }
  return {
    pageCount: Math.max(result.pageCount, pages.at(-1)?.page ?? 0),
    pages,
    truncated,
    ...(result.redacted ? { redacted: true } : {}),
  };
}

interface SnapshotPdfRun { text?: string; visualOnly?: boolean }
interface SnapshotPdfStory {
  blocks?: Array<{ runIds?: string[] }>;
  runs?: Record<string, SnapshotPdfRun | undefined>;
}
interface SnapshotPdfObject {
  type?: string | number;
  visible?: boolean;
  deleted?: boolean;
  annotationType?: string;
  metadata?: { pdfSubtype?: string };
  textStoryId?: string;
  runs?: SnapshotPdfRun[];
  run?: SnapshotPdfRun;
  cells?: Array<{ contentStoryId?: string }>;
}
interface SnapshotPdfPage {
  layers?: Array<{ visible?: boolean; opacity?: number; objectIds?: string[] }>;
}
interface SnapshotPdfDoc {
  document?: {
    pages?: SnapshotPdfPage[];
    objects?: Record<string, SnapshotPdfObject | undefined>;
    textStories?: Record<string, SnapshotPdfStory | undefined>;
  };
  documentShell?: { pageDirectory?: unknown[] };
}

/** Extracts bounded visible, non-redacted per-page text from a native Univer PDF snapshot JSON. */
export function extractPdfPagesFromSnapshot(snapshot: unknown, maxPages = MAX_PDF_PAGES): ExtractedPdf {
  const unit = (snapshot && typeof snapshot === "object" ? snapshot : {}) as SnapshotPdfDoc;
  const doc = unit.document;
  const rawPages = doc?.pages ?? [];
  const pageCount = unit.documentShell?.pageDirectory?.length ?? rawPages.length;
  const capPages = Math.max(1, Math.min(MAX_PDF_PAGES, maxPages));
  if (!doc || !rawPages.length) return { pageCount, pages: [], truncated: false };

  const objects = doc.objects ?? {};
  const stories = doc.textStories ?? {};
  const runsText = (runs: (SnapshotPdfRun | undefined)[] = []) =>
    runs.filter((run) => run && !run.visualOnly && typeof run.text === "string").map((run) => run!.text!).join("");
  const storyText = (id: string | undefined) => {
    const story = id ? stories[id] : undefined;
    if (!story?.blocks?.length) return "";
    return story.blocks.map((block) => runsText((block.runIds ?? []).map((key) => story.runs?.[key]))).join("\n");
  };
  const isRedaction = (obj: SnapshotPdfObject | undefined) =>
    Boolean(obj && (
      String(obj.type).toLowerCase() === "redaction"
      || String(obj.annotationType ?? "").toLowerCase() === "redact"
      || obj.metadata?.pdfSubtype === "/Redact"
    ));

  const redacted = Object.values(objects).some(isRedaction);
  const pages: PdfPageText[] = [];
  let totalChars = 0;
  let truncated = rawPages.length > capPages;

  for (let idx = 0; idx < rawPages.length; idx++) {
    const pageNumber = idx + 1;
    if (pageNumber > capPages) {
      truncated = true;
      break;
    }
    const page = rawPages[idx];
    const layers = page.layers ?? [];
    if (layers.some((layer) => (layer.objectIds ?? []).some((id) => isRedaction(objects[id])))) continue;
    const lines: string[] = [];
    for (const layer of layers) {
      if (layer.visible === false || layer.opacity === 0) continue;
      for (const id of layer.objectIds ?? []) {
        const obj = objects[id];
        if (!obj || obj.visible === false || obj.deleted) continue;
        const fromStory = storyText(obj.textStoryId);
        if (fromStory) lines.push(fromStory);
        else if (obj.runs?.length) lines.push(runsText(obj.runs));
        else if (obj.run) lines.push(runsText([obj.run]));
        if (obj.cells?.length) {
          for (const cell of obj.cells) {
            const cellText = storyText(cell.contentStoryId);
            if (cellText) lines.push(cellText);
          }
        }
      }
    }
    const text = lines.filter(Boolean).join("\n").trim();
    if (!text) continue;
    if (totalChars + text.length > MAX_PDF_CHARS) {
      const remaining = Math.max(0, MAX_PDF_CHARS - totalChars);
      if (remaining > 0) {
        pages.push({ page: pageNumber, text: text.slice(0, remaining).trim() });
        totalChars += remaining;
      }
      truncated = true;
      break;
    }
    pages.push({ page: pageNumber, text });
    totalChars += text.length;
  }

  return { pageCount: Math.max(pageCount, rawPages.length), pages, truncated, ...(redacted ? { redacted: true } : {}) };
}
