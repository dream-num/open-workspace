import type { DecisionEvidenceMenuTarget } from "@open-workspace/client-core/decision-evidence-menu";
import type { PinnedAnchor } from "@open-workspace/core/anchors";
import { FILE_RESOURCE_TYPE } from "@open-workspace/core/files";
import { normalizeAnchorQuote, QUOTE_CONTEXT_MAX_CHARS } from "@open-workspace/core/knowledge";

/*
 * Canonical "Use as evidence" target builders for ALL 4 Office item types named in Z.17 E.16 (BP91):
 *   1. Office comment (`comment` PinnedAnchor + quote)
 *   2. Sheet cell (`cell` PinnedAnchor + cell text quote)
 *   3. Doc / Smart Doc paragraph (`paragraph` PinnedAnchor + paragraph quote)
 *   4. Smart-table / Base record (`baseRecord` PinnedAnchor + record summary quote)
 *
 * Pure TypeScript with zero DOM/React/Univer runtime imports so unit tests run directly under Node.
 */

function cleanControlChars(raw: string): string {
  return raw.replace(/[\u0000-\u0008\u000b-\u001f]/gu, " ");
}

/** Matches `normalizeDocStreamWithOffsets`: collapses `\r\n`/`\r` to `\n` and replaces other control chars with `" "`. */
function normalizeDocSegment(raw: string): string {
  return raw.replace(/\r\n?/gu, "\n").replace(/[\u0000-\u0008\u000b-\u000c\u000e-\u001f]/gu, " ");
}

function isTrimmedCharCode(code: number): boolean {
  return code <= 32 || (code >= 0x7f && code <= 0xa0) || code === 0xfeff;
}

function columnLetters(column: number): string {
  let n = Math.max(0, Math.floor(column)) + 1;
  let out = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

/** 1. Office comment -> canonical `comment` PinnedAnchor + quote. */
export function buildOfficeCommentEvidenceTarget(input: {
  workspace: string;
  fileId: string;
  fileName?: string;
  subUnitId: string;
  threadId: string;
  commentId: string;
  text?: string;
  revision?: string;
}): DecisionEvidenceMenuTarget {
  const cleaned = input.text ? normalizeDocSegment(input.text).trim() : "";
  const quote = cleaned ? normalizeAnchorQuote({ exact: cleaned }) : undefined;
  const revision = input.revision?.trim() || undefined;
  const anchor: PinnedAnchor = {
    resource: { workspace: input.workspace, type: FILE_RESOURCE_TYPE, id: input.fileId },
    anchor: {
      kind: "comment",
      subUnitId: input.subUnitId,
      threadId: input.threadId,
      commentId: input.commentId,
      ...(quote ? { quote } : {}),
    },
    ...(revision ? { revision } : {}),
  };
  return {
    anchor,
    ...(quote ? { quote, excerpt: quote.exact } : {}),
    ...(input.fileName?.trim() ? { title: input.fileName.trim() } : {}),
    sourceApp: "office",
  };
}

/** 2. Sheet cell -> canonical `cell` PinnedAnchor + cell text quote. */
export function buildSheetCellEvidenceTarget(input: {
  workspace: string;
  fileId: string;
  fileName?: string;
  sheetId: string;
  sheetName?: string;
  row: number;
  column: number;
  a1?: string;
  cellText?: string;
  revision?: string;
}): DecisionEvidenceMenuTarget {
  const row = Math.max(0, Math.floor(input.row));
  const column = Math.max(0, Math.floor(input.column));
  const cleaned = input.cellText !== undefined ? cleanControlChars(input.cellText).trim() : "";
  const quote = cleaned ? normalizeAnchorQuote({ exact: cleaned }) : undefined;
  const revision = input.revision?.trim() || undefined;
  const cellRef = input.a1?.trim() || `${columnLetters(column)}${row + 1}`;
  const locationLabel = input.sheetName?.trim() ? `${input.sheetName.trim()}!${cellRef}` : cellRef;
  const title = input.fileName?.trim() ? `${input.fileName.trim()} · ${locationLabel}` : locationLabel;

  const anchor: PinnedAnchor = {
    resource: { workspace: input.workspace, type: FILE_RESOURCE_TYPE, id: input.fileId },
    anchor: {
      kind: "cell",
      sheetId: input.sheetId,
      row,
      column,
      ...(quote ? { quote } : {}),
    },
    ...(revision ? { revision } : {}),
  };

  return {
    anchor,
    ...(quote ? { quote, excerpt: quote.exact } : { excerpt: locationLabel }),
    title,
    sourceApp: "office",
  };
}

export interface ExtractedDocParagraph {
  start: number;
  text: string;
  prefix?: string;
  suffix?: string;
}

function contextAround(stream: string, start: number, end: number): { prefix?: string; suffix?: string } {
  const windowUnits = QUOTE_CONTEXT_MAX_CHARS * 2 + 4;
  let beforeRaw = "";
  if (start > 0) {
    let pStart = Math.max(0, start - windowUnits);
    if (pStart > 0 && pStart < start) {
      const lead = stream.charCodeAt(pStart);
      if (lead >= 0xdc00 && lead <= 0xdfff) pStart++;
    }
    if (pStart < start) beforeRaw = normalizeDocSegment(stream.slice(pStart, start));
  }
  let afterRaw = "";
  if (end < stream.length) {
    let sEnd = Math.min(stream.length, end + windowUnits);
    if (sEnd > end && sEnd < stream.length) {
      const trail = stream.charCodeAt(sEnd - 1);
      if (trail >= 0xd800 && trail <= 0xdbff) sEnd--;
    }
    if (sEnd > end) afterRaw = normalizeDocSegment(stream.slice(end, sEnd));
  }
  return {
    ...(beforeRaw.trim() ? { prefix: beforeRaw } : {}),
    ...(afterRaw.trim() ? { suffix: afterRaw } : {}),
  };
}

/**
 * Extracts the selected span or enclosing non-empty paragraph from a Univer Docs `dataStream`
 * with exact UTF-16 `start` offset and bounded `prefix`/`suffix` quote context.
 */
export function extractDocParagraphFromStream(
  dataStream: string,
  selectionStart = 0,
  selectionEnd = selectionStart,
): ExtractedDocParagraph | undefined {
  if (!dataStream) return undefined;
  const len = dataStream.length;
  const rawStart = Math.max(0, Math.min(len, Math.floor(Math.min(selectionStart, selectionEnd))));
  const rawEnd = Math.max(rawStart, Math.min(len, Math.floor(Math.max(selectionStart, selectionEnd))));

  // If the user explicitly highlighted text, anchor directly at the trimmed highlighted span.
  if (rawEnd > rawStart) {
    let trimmedStart = rawStart;
    let trimmedEnd = rawEnd;
    while (trimmedStart < trimmedEnd && isTrimmedCharCode(dataStream.charCodeAt(trimmedStart))) trimmedStart++;
    while (trimmedEnd > trimmedStart && isTrimmedCharCode(dataStream.charCodeAt(trimmedEnd - 1))) trimmedEnd--;
    if (trimmedEnd > trimmedStart) {
      const cleaned = normalizeDocSegment(dataStream.slice(trimmedStart, trimmedEnd)).trim();
      if (cleaned) {
        const ctx = contextAround(dataStream, trimmedStart, trimmedEnd);
        return { start: trimmedStart, text: cleaned, ...ctx };
      }
    }
  }

  // Otherwise locate the paragraph enclosing `rawStart` (Univer terminates paragraphs with `\r`).
  const isBreak = (ch: string) => ch === "\r" || ch === "\n";
  const paragraphAt = (cursor: number): ExtractedDocParagraph | undefined => {
    let pStart = Math.max(0, Math.min(len, cursor));
    if (pStart === len && pStart > 0) pStart--;
    while (pStart > 0 && isBreak(dataStream[pStart]) && isBreak(dataStream[pStart - 1])) pStart--;
    while (pStart > 0 && !isBreak(dataStream[pStart - 1])) pStart--;
    let pEnd = pStart;
    while (pEnd < len && !isBreak(dataStream[pEnd])) pEnd++;
    const line = dataStream.slice(pStart, pEnd);
    const cleanedLine = cleanControlChars(line);
    const trimmed = cleanedLine.trim();
    if (!trimmed) return undefined;
    const leadingTrim = cleanedLine.length - cleanedLine.trimStart().length;
    const start = pStart + leadingTrim;
    const end = start + trimmed.length;
    return { start, text: trimmed, ...contextAround(dataStream, start, end) };
  };

  const enclosing = paragraphAt(rawStart);
  if (enclosing) return enclosing;

  // Fallback: first non-empty paragraph in the document body.
  let idx = 0;
  while (idx < len) {
    while (idx < len && isBreak(dataStream[idx])) idx++;
    if (idx >= len) break;
    const found = paragraphAt(idx);
    if (found) return found;
    while (idx < len && !isBreak(dataStream[idx])) idx++;
  }
  return undefined;
}

/** 3. Doc / Smart Doc paragraph -> canonical `paragraph` PinnedAnchor + paragraph quote. */
export function buildDocParagraphEvidenceTarget(input: {
  workspace: string;
  fileId: string;
  fileName?: string;
  start: number;
  segmentId?: string;
  text?: string;
  prefix?: string;
  suffix?: string;
  revision?: string;
}): DecisionEvidenceMenuTarget {
  const start = Math.max(0, Math.floor(input.start));
  const cleaned = input.text ? normalizeDocSegment(input.text).trim() : "";
  const quote = cleaned
    ? normalizeAnchorQuote({
        exact: cleaned,
        ...(input.prefix ? { prefix: input.prefix } : {}),
        ...(input.suffix ? { suffix: input.suffix } : {}),
      })
    : undefined;
  const revision = input.revision?.trim() || undefined;
  const segmentId = input.segmentId?.trim() || undefined;

  const anchor: PinnedAnchor = {
    resource: { workspace: input.workspace, type: FILE_RESOURCE_TYPE, id: input.fileId },
    anchor: {
      kind: "paragraph",
      start,
      ...(segmentId ? { segmentId } : {}),
      ...(quote ? { quote } : {}),
    },
    ...(revision ? { revision } : {}),
  };

  return {
    anchor,
    ...(quote ? { quote, excerpt: quote.exact } : {}),
    ...(input.fileName?.trim() ? { title: input.fileName.trim() } : {}),
    sourceApp: "office",
  };
}

function stringifyBaseCellValue(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return cleanControlChars(value).trim();
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) {
    return value.map(stringifyBaseCellValue).filter(Boolean).join(", ");
  }
  if (typeof value === "object") {
    const rec = value as Record<string, unknown>;
    for (const key of ["name", "label", "title", "text", "value"]) {
      const candidate = rec[key];
      if (typeof candidate === "string" && candidate.trim()) return candidate.trim();
    }
  }
  return "";
}

/** Formats a smart-table / Base record's non-empty fields into a concise quote summary. */
export function formatBaseRecordSummary(
  fields: readonly { id: string; name: string }[],
  values: Readonly<Record<string, unknown>>,
  primaryFieldId?: string,
): string {
  const ordered = primaryFieldId
    ? [
        ...fields.filter((f) => f.id === primaryFieldId),
        ...fields.filter((f) => f.id !== primaryFieldId),
      ]
    : [...fields];

  const parts: string[] = [];
  for (const field of ordered) {
    const rendered = stringifyBaseCellValue(values[field.id]);
    if (!rendered) continue;
    parts.push(field.id === primaryFieldId && parts.length === 0 ? rendered : `${field.name}: ${rendered}`);
    if (parts.length >= 6) break;
  }
  if (parts.length > 0) return parts.join(" · ");

  for (const [, raw] of Object.entries(values)) {
    const rendered = stringifyBaseCellValue(raw);
    if (rendered) parts.push(rendered);
    if (parts.length >= 6) break;
  }
  return parts.join(" · ");
}

/**
 * 4. Smart-table / Base record -> canonical `baseRecord` PinnedAnchor + record summary quote.
 * Note: `baseRecord` PassageAnchor carries `{ kind, tableId, recordId }` only; the record summary
 * quote lives on `target.quote` / `target.excerpt` (top-level `EvidenceItem.quote`).
 */
export function buildBaseRecordEvidenceTarget(input: {
  workspace: string;
  fileId: string;
  fileName?: string;
  tableId: string;
  tableName?: string;
  recordId: string;
  summary?: string;
  revision?: string;
}): DecisionEvidenceMenuTarget {
  const cleaned = input.summary ? cleanControlChars(input.summary).trim() : "";
  const quote = cleaned ? normalizeAnchorQuote({ exact: cleaned }) : undefined;
  const revision = input.revision?.trim() || undefined;
  const tableLabel = input.tableName?.trim() || input.tableId;
  const title = input.fileName?.trim() ? `${input.fileName.trim()} · ${tableLabel}` : tableLabel;

  const anchor: PinnedAnchor = {
    resource: { workspace: input.workspace, type: FILE_RESOURCE_TYPE, id: input.fileId },
    anchor: {
      kind: "baseRecord",
      tableId: input.tableId,
      recordId: input.recordId,
    },
    ...(revision ? { revision } : {}),
  };

  return {
    anchor,
    ...(quote ? { quote, excerpt: quote.exact } : { excerpt: `${tableLabel} (${input.recordId})` }),
    title,
    sourceApp: "office",
  };
}
