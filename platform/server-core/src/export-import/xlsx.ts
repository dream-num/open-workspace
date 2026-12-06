import { WorkspaceError } from "@open-workspace/core/errors";
import { EXPORT_IMPORT_MAX_CONTACTS_PER_FILE } from "@open-workspace/core/export-import";
import { readArchiveSafely } from "./zip.ts";

/*
 * Pure-TypeScript, XXE-proof OOXML (.xlsx) tabular reader for Feishu & DingTalk address book exports (BP53).
 *
 * Reads the first worksheet from a standard `.xlsx` package using our hardened ZIP extractor (`readArchiveSafely`)
 * and a linear-time XML scanner without DTD expansion, external entity resolution, or third-party dependencies.
 */

const MAX_XLSX_ARCHIVE_BYTES = 16 * 1024 * 1024;
const MAX_XLSX_UNCOMPRESSED_BYTES = 32 * 1024 * 1024;
const MAX_XLSX_ENTRIES = 200;
const MAX_XLSX_COLUMNS = 128;

function decodeXmlEntities(text: string): string {
  if (!text.includes("&")) return text;
  return text.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|amp|lt|gt|quot|apos);/g, (_match, entity: string) => {
    if (entity === "amp") return "&";
    if (entity === "lt") return "<";
    if (entity === "gt") return ">";
    if (entity === "quot") return "\"";
    if (entity === "apos") return "'";
    if (entity.startsWith("#x") || entity.startsWith("#X")) {
      const cp = Number.parseInt(entity.slice(2), 16);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : "";
    }
    if (entity.startsWith("#")) {
      const cp = Number.parseInt(entity.slice(1), 10);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : "";
    }
    return "";
  });
}

function readAttr(tagAttributes: string, attrName: string): string | undefined {
  let i = 0;
  const len = tagAttributes.length;
  while (i < len) {
    while (i < len && /\s/.test(tagAttributes[i])) i++;
    const nameStart = i;
    while (i < len && tagAttributes[i] !== "=" && !/\s/.test(tagAttributes[i])) i++;
    const name = tagAttributes.slice(nameStart, i);
    while (i < len && /\s/.test(tagAttributes[i])) i++;
    if (i >= len || tagAttributes[i] !== "=") continue;
    i++; // '='
    while (i < len && /\s/.test(tagAttributes[i])) i++;
    const quote = tagAttributes[i];
    if (quote !== "\"" && quote !== "'") continue;
    i++;
    const valStart = i;
    while (i < len && tagAttributes[i] !== quote) i++;
    const value = tagAttributes.slice(valStart, i);
    i++; // closing quote
    if (name === attrName) return decodeXmlEntities(value);
  }
  return undefined;
}

/** Converts an Excel column letters reference (e.g. "A" -> 0, "Z" -> 25, "AA" -> 26) to zero-based index. */
function columnIndexFromCellRef(ref: string): number {
  let col = 0;
  let found = false;
  for (let i = 0; i < ref.length; i++) {
    const code = ref.charCodeAt(i);
    if (code >= 65 && code <= 90) {
      col = col * 26 + (code - 64);
      found = true;
    } else if (code >= 97 && code <= 122) {
      col = col * 26 + (code - 96);
      found = true;
    } else {
      break;
    }
  }
  return found ? col - 1 : -1;
}

/** Extracts text inside all `<t ...>...</t>` elements within an XML fragment (linear scan). */
function extractTextRuns(fragment: string): string {
  let out = "";
  let pos = 0;
  while (pos < fragment.length) {
    const start = fragment.indexOf("<t", pos);
    if (start < 0) break;
    const nextChar = fragment[start + 2];
    if (nextChar !== ">" && nextChar !== " " && nextChar !== "\t" && nextChar !== "\n" && nextChar !== "\r" && nextChar !== "/") {
      pos = start + 2;
      continue;
    }
    const openEnd = fragment.indexOf(">", start);
    if (openEnd < 0) break;
    if (fragment[openEnd - 1] === "/") {
      pos = openEnd + 1;
      continue;
    }
    const close = fragment.indexOf("</t>", openEnd + 1);
    if (close < 0) break;
    out += decodeXmlEntities(fragment.slice(openEnd + 1, close));
    pos = close + 4;
  }
  return out;
}

function assertNoXmlDtd(xml: string): void {
  if (/<!DOCTYPE\b|<!ENTITY\b/i.test(xml)) {
    throw new WorkspaceError("invalid_input", "The .xlsx file contains disallowed XML DTD declarations.");
  }
}

/** Linear-time parser for `xl/sharedStrings.xml`. */
function parseSharedStrings(xml: string): string[] {
  const strings: string[] = [];
  let pos = 0;
  while (pos < xml.length) {
    const start = xml.indexOf("<si", pos);
    if (start < 0) break;
    const nextChar = xml[start + 3];
    if (nextChar !== ">" && nextChar !== " " && nextChar !== "\t" && nextChar !== "\n" && nextChar !== "\r" && nextChar !== "/") {
      pos = start + 3;
      continue;
    }
    const openEnd = xml.indexOf(">", start);
    if (openEnd < 0) break;
    if (xml[openEnd - 1] === "/") {
      strings.push("");
      pos = openEnd + 1;
      continue;
    }
    const close = xml.indexOf("</si>", openEnd + 1);
    if (close < 0) break;
    strings.push(extractTextRuns(xml.slice(openEnd + 1, close)));
    pos = close + 5;
  }
  return strings;
}

/** Resolves the first worksheet entry path from workbook + rels, falling back to `xl/worksheets/sheet1.xml`. */
function resolveFirstSheetPath(files: Map<string, Buffer>): string | undefined {
  const workbookBuf = files.get("xl/workbook.xml");
  const relsBuf = files.get("xl/_rels/workbook.xml.rels");
  if (workbookBuf) assertNoXmlDtd(workbookBuf.toString("utf8"));
  if (relsBuf) assertNoXmlDtd(relsBuf.toString("utf8"));
  if (workbookBuf && relsBuf) {
    const wb = workbookBuf.toString("utf8");
    const rels = relsBuf.toString("utf8");
    const sheetStart = wb.indexOf("<sheet ");
    if (sheetStart >= 0) {
      const sheetEnd = wb.indexOf(">", sheetStart);
      if (sheetEnd > sheetStart) {
        const attrs = wb.slice(sheetStart + 7, sheetEnd);
        const relId = readAttr(attrs, "r:id");
        if (relId) {
          let pos = 0;
          while (pos < rels.length) {
            const relStart = rels.indexOf("<Relationship ", pos);
            if (relStart < 0) break;
            const relEnd = rels.indexOf(">", relStart);
            if (relEnd < 0) break;
            const relAttrs = rels.slice(relStart + 14, relEnd);
            if (readAttr(relAttrs, "Id") === relId) {
              const target = readAttr(relAttrs, "Target");
              if (target) {
                const clean = target.replace(/^\/+/, "");
                const candidate = clean.startsWith("xl/") ? clean : `xl/${clean}`;
                if (files.has(candidate)) return candidate;
              }
              break;
            }
            pos = relEnd + 1;
          }
        }
      }
    }
  }
  if (files.has("xl/worksheets/sheet1.xml")) return "xl/worksheets/sheet1.xml";
  for (const path of files.keys()) {
    if (path.startsWith("xl/worksheets/") && path.endsWith(".xml")) return path;
  }
  return undefined;
}

/** Extracts text inside `<v>...</v>` within a single `<c>...</c>` element. */
function extractValueTag(cellXml: string): string | undefined {
  const open = cellXml.indexOf("<v");
  if (open < 0) return undefined;
  const openEnd = cellXml.indexOf(">", open);
  if (openEnd < 0 || cellXml[openEnd - 1] === "/") return "";
  const close = cellXml.indexOf("</v>", openEnd + 1);
  if (close < 0) return undefined;
  return decodeXmlEntities(cellXml.slice(openEnd + 1, close));
}

/**
 * Reads tabular string rows from the first worksheet of an `.xlsx` workbook.
 * Rejects XXE/DTD declarations and enforces strict ZIP & row count limits.
 */
export function readXlsxRows(
  bytes: Uint8Array,
  options: { maxRows?: number } = {},
): string[][] {
  const maxRows = options.maxRows ?? EXPORT_IMPORT_MAX_CONTACTS_PER_FILE + 1;
  const extracted = readArchiveSafely(bytes, {
    maxArchiveBytes: MAX_XLSX_ARCHIVE_BYTES,
    maxEntries: MAX_XLSX_ENTRIES,
    maxUncompressedBytes: MAX_XLSX_UNCOMPRESSED_BYTES,
    maxSingleFileBytes: MAX_XLSX_ARCHIVE_BYTES,
    maxCompressionRatio: 100,
  });
  const files = new Map<string, Buffer>(extracted.map((entry) => [entry.path, entry.data]));
  const sheetPath = resolveFirstSheetPath(files);
  if (!sheetPath) {
    throw new WorkspaceError("invalid_input", "The .xlsx file does not contain a readable worksheet.");
  }

  const sharedBuf = files.get("xl/sharedStrings.xml");
  let sharedStrings: string[] = [];
  if (sharedBuf) {
    const sharedXml = sharedBuf.toString("utf8");
    assertNoXmlDtd(sharedXml);
    sharedStrings = parseSharedStrings(sharedXml);
  }

  const sheetXml = files.get(sheetPath)!.toString("utf8");
  assertNoXmlDtd(sheetXml);

  const rows: string[][] = [];
  let pos = 0;
  while (pos < sheetXml.length) {
    const rowStart = sheetXml.indexOf("<row", pos);
    if (rowStart < 0) break;
    const afterTag = sheetXml[rowStart + 4];
    if (afterTag !== ">" && afterTag !== " " && afterTag !== "\t" && afterTag !== "\n" && afterTag !== "\r" && afterTag !== "/") {
      pos = rowStart + 4;
      continue;
    }
    const rowOpenEnd = sheetXml.indexOf(">", rowStart);
    if (rowOpenEnd < 0) break;
    if (sheetXml[rowOpenEnd - 1] === "/") {
      pos = rowOpenEnd + 1;
      continue;
    }
    const rowClose = sheetXml.indexOf("</row>", rowOpenEnd + 1);
    if (rowClose < 0) break;
    const rowBody = sheetXml.slice(rowOpenEnd + 1, rowClose);
    pos = rowClose + 6;

    const cells: string[] = [];
    let cPos = 0;
    let implicitCol = 0;
    while (cPos < rowBody.length) {
      const cStart = rowBody.indexOf("<c", cPos);
      if (cStart < 0) break;
      const cNext = rowBody[cStart + 2];
      if (cNext !== ">" && cNext !== " " && cNext !== "\t" && cNext !== "\n" && cNext !== "\r" && cNext !== "/") {
        cPos = cStart + 2;
        continue;
      }
      const cOpenEnd = rowBody.indexOf(">", cStart);
      if (cOpenEnd < 0) break;
      const attrs = rowBody.slice(cStart + 2, cOpenEnd);
      const selfClosing = rowBody[cOpenEnd - 1] === "/";
      let cellInner = "";
      if (selfClosing) {
        cPos = cOpenEnd + 1;
      } else {
        const cClose = rowBody.indexOf("</c>", cOpenEnd + 1);
        if (cClose < 0) break;
        cellInner = rowBody.slice(cOpenEnd + 1, cClose);
        cPos = cClose + 4;
      }

      const ref = readAttr(attrs, "r");
      const colIndex = ref ? columnIndexFromCellRef(ref) : implicitCol;
      implicitCol = colIndex >= 0 ? colIndex + 1 : implicitCol + 1;
      if (colIndex < 0 || colIndex >= MAX_XLSX_COLUMNS) continue;

      const cellType = readAttr(attrs, "t") ?? "";
      let value = "";
      if (cellType === "s") {
        const idxStr = extractValueTag(cellInner);
        const idx = idxStr !== undefined ? Number.parseInt(idxStr.trim(), 10) : -1;
        value = idx >= 0 && idx < sharedStrings.length ? sharedStrings[idx] : "";
      } else if (cellType === "inlineStr") {
        value = extractTextRuns(cellInner);
      } else if (cellType === "b") {
        value = extractValueTag(cellInner)?.trim() === "1" ? "TRUE" : "FALSE";
      } else {
        value = extractValueTag(cellInner) ?? "";
      }

      while (cells.length < colIndex) cells.push("");
      cells[colIndex] = value;
    }

    if (cells.some((cell) => cell.trim().length > 0)) {
      if (rows.length >= maxRows) {
        throw new WorkspaceError("invalid_input", `Spreadsheet exceeds maximum allowed row count (${maxRows} rows).`);
      }
      rows.push(cells);
    }
  }

  return rows;
}
