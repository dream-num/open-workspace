import { normalizeAnchorQuote, QUOTE_CONTEXT_MAX_CHARS, type PassageAnchor, type PassageAnchorQuote, type SourcePassage } from "@open-workspace/core/knowledge";
import { BaseFieldType, type IBaseSnapshot, type IDocumentData, type IWorkbookData } from "@univerjs/core";
import { getBoardConnectorLabelText, type IBoardData, type IBoardPageElement } from "@univerjs-pro/boards";
import { indexPdf } from "./knowledge-pdf.ts";
import type { IPdfUnitData } from "@univerjs-pro/pdfs";
import type { ISlideData } from "@univerjs-pro/slides";
import { slideElementText } from "./slide-text.ts";
import { indexWorkbook, type SheetDependencies } from "./knowledge-sheet.ts";
import { commentLocations, visibleBoardPages, visibleSlides } from "./knowledge-comments.ts";

export type AddPassage = (anchor: SourcePassage["anchor"], text: string | undefined, field?: SourcePassage["field"], key?: string) => void;

export function sourceLanguage(tag: unknown) {
  if (typeof tag !== "string" || !tag) return "und";
  try { return Intl.getCanonicalLocales(tag.replace(/^([a-z]{2,3})([A-Z]{2})$/, "$1-$2"))[0] ?? "und"; }
  catch { return "und"; }
}
const plain = (s: string) => s.replace(/[\u0000-\u0008\u000b-\u001f]/gu, " ").trim();

// Bounded local UTF-16 window: 2 code units per astral code point plus 2 extra units for surrogate-pair clamping.
const QUOTE_CONTEXT_WINDOW_UNITS = QUOTE_CONTEXT_MAX_CHARS * 2 + 2;

const isHighSurrogate = (code: number) => code >= 0xd800 && code <= 0xdbff;
const isLowSurrogate = (code: number) => code >= 0xdc00 && code <= 0xdfff;

/** Slices a bounded prefix/suffix window without splitting UTF-16 surrogate pairs. */
function sliceBoundedWindow(text: string, start: number, end: number): string {
  let lo = Math.max(0, start);
  let hi = Math.min(text.length, end);
  if (lo < hi && lo > 0 && isLowSurrogate(text.charCodeAt(lo))) lo++;
  if (hi > lo && hi < text.length && isHighSurrogate(text.charCodeAt(hi - 1))) hi--;
  return lo < hi ? text.slice(lo, hi) : "";
}

function cleanContext(text: string | undefined, side: "prefix" | "suffix"): string | undefined {
  if (typeof text !== "string" || !text) return undefined;
  const bounded = text.length > QUOTE_CONTEXT_WINDOW_UNITS
    ? side === "prefix"
      ? sliceBoundedWindow(text, text.length - QUOTE_CONTEXT_WINDOW_UNITS, text.length)
      : sliceBoundedWindow(text, 0, QUOTE_CONTEXT_WINDOW_UNITS)
    : text;
  const normalized = bounded.replace(/\r\n|\r/gu, "\n").replace(/[\u0000-\u0008\u000b-\u001f]/gu, " ");
  const trimmed = side === "prefix" ? normalized.trimStart() : normalized.trimEnd();
  return trimmed.trim().length > 0 ? trimmed : undefined;
}

/** Builds a normalized `PassageAnchorQuote` (exact + <=32 code point prefix/suffix) for text-bearing Office passages (E.8). */
export function quoteForText(input: string | undefined, prefix?: string, suffix?: string): PassageAnchorQuote | undefined {
  const exact = typeof input === "string" ? plain(input) : "";
  if (!exact) return undefined;
  const boundedPrefix = cleanContext(prefix, "prefix");
  const boundedSuffix = cleanContext(suffix, "suffix");
  return normalizeAnchorQuote({
    exact,
    ...(boundedPrefix ? { prefix: boundedPrefix } : {}),
    ...(boundedSuffix ? { suffix: boundedSuffix } : {}),
  });
}

function coordinateAnchor(anchor: PassageAnchor): PassageAnchor {
  if ("quote" in anchor && anchor.quote !== undefined) {
    const { quote: _quote, ...rest } = anchor;
    return rest as PassageAnchor;
  }
  return anchor;
}

export function addPassage(passages: SourcePassage[], language: string): AddPassage {
  return (anchor, input, field, key) => {
    const text = typeof input === "string" ? plain(input) : "";
    if (!text) return;
    // Strip variable quote text from the default coordinate key so passage IDs and incremental sheet deltas stay stable.
    const base = coordinateAnchor(anchor);
    passages.push({ key: key ?? JSON.stringify(field ? [base, field] : base), anchor, language, text, ...(field && { field }) });
  };
}

function boardText(element: IBoardPageElement) {
  switch (element.type) {
    case "text": return element.textData?.body?.dataStream ?? element.text;
    case "placeholder": return element.text;
    case "shape": {
      const text = element.shapeData?.shapeText;
      return text && "dataModel" in text ? text.dataModel?.doc?.body?.dataStream ?? text.text : text?.text;
    }
    case "container": return element.containerData?.titleVisible !== false ? element.containerData?.title : undefined;
    case "connector": return element.connectorData?.labels?.map(getBoardConnectorLabelText).join("\n");
    default: return undefined;
  }
}

function indexBase(base: IBaseSnapshot, add: AddPassage) {
  for (const tableId of base.tableOrder ?? []) {
    const table = base.tables?.[tableId];
    if (!table) continue;
    for (const [recordId, record] of Object.entries(table.records ?? {})) {
      if (!record) continue;
      const parts: string[] = [];
      for (const fieldId of table.fieldOrder ?? []) {
        const field = table.fields?.[fieldId];
        if (!field || field.system || field.type === BaseFieldType.Attachment) continue;
        const row = table.rowIndex?.[recordId], col = table.colIndex?.[fieldId];
        const cell = row !== undefined && col !== undefined ? table.cellData?.[row]?.[col] : undefined;
        const value = cell?.p?.body?.dataStream ?? cell?.v ?? record.values?.[fieldId];
        if (value == null) continue;
        let visible: string | undefined;
        if (field.type === BaseFieldType.SingleSelect || field.type === BaseFieldType.MultiSelect) {
          const options = Array.isArray(field.config?.options) ? field.config.options : [];
          const ids = Array.isArray(value) ? value : table.resources?.multiValueSets?.[String(value)] ?? [value];
          visible = ids.map(id => options.find(option => typeof option === "string" ? option === id : option?.id === id))
            .map(option => typeof option === "string" ? option : option?.name).filter(Boolean).join(", ");
        } else if (typeof value === "object") {
          if ("text" in value && typeof value.text === "string") visible = value.text;
        } else if ([BaseFieldType.Text, BaseFieldType.Number, BaseFieldType.Currency, BaseFieldType.Progress, BaseFieldType.Rating,
          BaseFieldType.Checkbox, BaseFieldType.Date, BaseFieldType.Email, BaseFieldType.Phone, BaseFieldType.Formula, BaseFieldType.Link].includes(field.type)) {
          visible = String(value);
        }
        if (visible?.trim()) parts.push(field.name + ": " + visible);
      }
      add({ kind: "baseRecord", tableId, recordId }, parts.join("\n"), "record");
    }
  }
}

export function officePassages(kind: string, snapshot: unknown, includeSnapshotComments = true, dependencies?: SheetDependencies): SourcePassage[] {
  const passages: SourcePassage[] = [];
  if (!snapshot || typeof snapshot !== "object") return passages;
  const add = addPassage(passages, sourceLanguage((snapshot as { locale?: string }).locale));
  if (kind === "doc" || kind === "smartdoc") {
    const doc = snapshot as IDocumentData;
    const collect = (body: IDocumentData["body"], segmentId?: string) => {
      if (typeof body?.dataStream !== "string") return;
      const stream = body.dataStream;
      for (const match of stream.matchAll(/[^\r\n]+/gu)) {
        const raw = match[0];
        const leadingWs = raw.length - raw.trimStart().length;
        const trailingWs = raw.length - raw.trimEnd().length;
        const trimmedStart = match.index + leadingWs;
        const trimmedEnd = match.index + raw.length - trailingWs;
        if (trimmedStart >= trimmedEnd) continue;
        const prefix = sliceBoundedWindow(stream, trimmedStart - QUOTE_CONTEXT_WINDOW_UNITS, trimmedStart);
        const suffix = sliceBoundedWindow(stream, trimmedEnd, trimmedEnd + QUOTE_CONTEXT_WINDOW_UNITS);
        const quote = quoteForText(raw, prefix, suffix);
        add({ kind: "paragraph", start: match.index, ...(segmentId ? { segmentId } : {}), ...(quote ? { quote } : {}) }, raw);
      }
    };
    collect(doc.body);
    for (const [segmentId, segment] of [...Object.entries(doc.headers ?? {}), ...Object.entries(doc.footers ?? {})]) collect(segment?.body, segmentId);
  } else if (kind === "sheet") {
    indexWorkbook(snapshot as IWorkbookData, add, dependencies);
  } else if (kind === "slide") {
    const deck = snapshot as ISlideData;
    for (const [slideId, slide] of visibleSlides(deck)) {
      for (const elementId of slide.elementOrder ?? []) {
        const element = slide.elements?.[elementId];
        if (element && element.visible !== false) add({ kind: "slide", slideId, elementId }, slideElementText(element));
      }
      add({ kind: "slide", slideId }, slide.speakerNotes);
    }
  } else if (kind === "pdf") {
    indexPdf(snapshot as IPdfUnitData, add);
  } else if (kind === "base") {
    indexBase(snapshot as IBaseSnapshot, add);
  } else if (kind === "board") {
    const board = snapshot as IBoardData;
    for (const [pageId, page] of visibleBoardPages(board)) {
      for (const elementId of page.elementOrder ?? []) {
        const element = page.elements?.[elementId];
        if (element && element.visible !== false) add({ kind: "boardElement", pageId, elementId }, boardText(element));
      }
    }
  }
  if (includeSnapshotComments) {
    for (const { subUnitId, thread } of commentLocations(kind, snapshot)) {
      for (const comment of [thread, ...thread.children ?? []]) {
        if (comment.threadId === thread.threadId && comment.id) {
          const text = comment.text?.dataStream;
          const quote = quoteForText(text);
          add({ kind: "comment", subUnitId, threadId: thread.threadId, commentId: comment.id, ...(quote ? { quote } : {}) }, text, "comment");
        }
      }
    }
  }
  return passages;
}
