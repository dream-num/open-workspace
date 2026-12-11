import { getBodySlice, getParagraphContentStartOffset, resolveSectionHeaderFooterReference, type IDocumentBody, type IDocumentData, type IWorkbookData } from "@univerjs/core";
import { getTopLevelSectionBreaks } from "@univerjs/docs";
import type { Binding } from "./parts.ts";
import { formulasOf, sameFormula, type Operation } from "./parts-structure.ts";

/*
 * What a document's content holds inside one protected part (PP1, decision 0095): the cells of a range, a sheet, a
 * section, a slide with what is on it, a record. The check of a change compares it before and after (parts-guard.ts),
 * so that a change the SDK's permission analysis does not know is still refused where it reaches into a part, and one
 * that leaves a part as it was, only moved by rows above it or text before it, is not.
 */

type Json = Record<string, unknown>;
const record = (value: unknown): Json | undefined => value && typeof value === "object" && !Array.isArray(value) ? value as Json : undefined;
const decoded = (id: string) => id.split("/").map((segment) => { try { return decodeURIComponent(segment); } catch { return segment; } });

/** Resources that say nothing of a part's content: its protections, the conversation about it, and how people look at it. */
const NOT_CONTENT = /PROTECTION|PERMISSION|AuthzIoMock|COMMENT|FILTER|HISTORY/i;
/** What an editor keeps by itself beside the content: heights it measured, a formula's last answer, who changed it last. */
const DERIVED = new Set(["ah", "ia", "rev", "updatedAt", "updatedBy", "customDecorations", "dirty"]);
const derived = (key: string) => DERIVED.has(key) || /lastvalue/i.test(key);

/** A value in one form whatever order its keys came in, without what is derived or empty. */
export function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  const object = record(value);
  if (!object) return value;
  const entries = Object.entries(object).filter(([key, item]) => item !== undefined && item !== null && !derived(key))
    .map(([key, item]) => [key, canonical(item)] as const).filter(([, item]) => !(record(item) && !Object.keys(item as Json).length) && !(Array.isArray(item) && !item.length));
  return Object.fromEntries(entries.sort(([left], [right]) => left < right ? -1 : 1));
}

function resources(snapshot: unknown): { name: string; data: unknown }[] {
  const list = (snapshot as { resources?: { name: string; data: string }[] }).resources;
  return (Array.isArray(list) ? list : []).filter(({ name }) => !NOT_CONTENT.test(name)).map(({ name, data }) => {
    try { return { name, data: data ? JSON.parse(data) as unknown : undefined }; } catch { return { name, data }; }
  });
}

/** What the document keeps beside its body for the objects a part holds, such as a chart's data or a table's cells: every entry kept under, or naming itself by, one of the ids. */
function linked(snapshot: unknown, ids: Set<string>) {
  const found: Json = {};
  if (!ids.size) return found;
  const look = (value: unknown, path: string) => {
    if (Array.isArray(value)) { value.forEach((item, index) => look(item, `${path}/${(record(item)?.id as string | undefined) ?? index}`)); return; }
    const object = record(value);
    if (!object) return;
    for (const [key, item] of Object.entries(object)) {
      if (ids.has(key) || (typeof record(item)?.id === "string" && ids.has(record(item)!.id as string))) found[`${path}/${key}`] = item;
      else look(item, `${path}/${key}`);
    }
  };
  for (const { name, data } of resources(snapshot)) look(data, name);
  return found;
}
/** The ids an object names: its own and those of its chart, table, drawing or file. */
function idsIn(value: unknown, into = new Set<string>()) {
  if (Array.isArray(value)) { for (const item of value) idsIn(item, into); return into; }
  for (const [key, item] of Object.entries(record(value) ?? {})) {
    if (typeof item === "string") { if (/^(id|chartId|tableId|drawingId|blockId|dataSourceId|shapeId)$/.test(key)) into.add(item); } else idsIn(item, into);
  }
  return into;
}

/* ---- sheets ---- */

interface Block { startRow: number; endRow: number; startColumn: number; endColumn: number }
const across = (left: Block, right: Block) => left.startRow <= right.endRow && right.startRow <= left.endRow && left.startColumn <= right.endColumn && right.startColumn <= left.endColumn;
const whole = (range: Partial<Block>): Block => ({
  startRow: Number.isFinite(range.startRow) ? range.startRow! : 0, endRow: Number.isFinite(range.endRow) ? range.endRow! : Infinity,
  startColumn: Number.isFinite(range.startColumn) ? range.startColumn! : 0, endColumn: Number.isFinite(range.endColumn) ? range.endColumn! : Infinity,
});

/** What a sheet keeps beside its cells inside a block: its rules, notes and links there, at places counted from the block's corner. */
function besides(value: unknown, block: Block): unknown[] {
  const found: unknown[] = [];
  const look = (item: unknown, key: string) => {
    if (Array.isArray(item)) { for (const entry of item) look(entry, key); return; }
    const object = record(item);
    if (!object) return;
    const ranges = Array.isArray(object.ranges) ? object.ranges as Block[] : record(object.range) ? [object.range as unknown as Block] : undefined;
    if (ranges) {
      const inside = ranges.map(whole).filter((range) => across(range, block)).map((range) => ({
        startRow: Math.max(range.startRow, block.startRow) - block.startRow, endRow: Math.min(range.endRow, block.endRow) - block.startRow,
        startColumn: Math.max(range.startColumn, block.startColumn) - block.startColumn, endColumn: Math.min(range.endColumn, block.endColumn) - block.startColumn,
      }));
      if (inside.length) found.push({ ...object, ranges: inside, range: undefined });
      return;
    }
    const row = object.row ?? object.startRow;
    const column = object.column ?? object.col ?? object.startColumn;
    if (typeof row === "number" && typeof column === "number") {
      if (row >= block.startRow && row <= block.endRow && column >= block.startColumn && column <= block.endColumn) found.push({ ...object, row: row - block.startRow, column: column - block.startColumn, col: undefined });
      return;
    }
    const keys = Object.keys(object);
    if (keys.length && keys.every((name) => /^\d+$/.test(name)) && keys.every((name) => Object.keys(record(object[name]) ?? { x: 0 }).every((inner) => /^\d+$/.test(inner)))) {
      for (const [at, cells] of Object.entries(object)) for (const [across1, cell] of Object.entries(record(cells) ?? {})) {
        if (Number(at) >= block.startRow && Number(at) <= block.endRow && Number(across1) >= block.startColumn && Number(across1) <= block.endColumn) found.push([Number(at) - block.startRow, Number(across1) - block.startColumn, cell]);
      }
      return;
    }
    for (const [name, entry] of Object.entries(object)) look(entry, name);
  };
  look(value, "");
  return found;
}

/** A cell's stored content, with shared formulas resolved and styles compared by value. */
interface Held { f?: string; [key: string]: unknown }
const cellsOf = (workbook: IWorkbookData, sheet: IWorkbookData["sheets"][string]) => {
  const formula = formulasOf(sheet.cellData as never);
  return (row: number, column: number, cell: Json | undefined): Held => {
    const { f: _f, si: _si, s, ...rest } = cell ?? {};
    const f = formula(row, column);
    return { ...rest, f, s: typeof s === "string" ? workbook.styles?.[s] ?? s : s };
  };
};

/** Read short spans directly. For open-ended or large sparse spans, visit the stored entries. */
function* inSpan<T>(matrix: Record<number, T> | undefined, start: number, end: number): Generator<[number, T]> {
  if (!matrix) return;
  if (end - start < 256) {
    for (let at = start; at <= end; at++) if (matrix[at] !== undefined) yield [at, matrix[at]];
  } else {
    for (const [key, value] of Object.entries(matrix)) {
      const at = Number(key);
      if (at >= start && at <= end) yield [at, value];
    }
  }
}

/** What a workbook holds in a part, its formulas apart: they are compared by what they say, not by their text. */
function inSheet(workbook: IWorkbookData, binding: Binding): { rest: unknown; formulas: Map<string, string> } | undefined {
  const sheet = binding.subUnitId ? workbook.sheets?.[binding.subUnitId] : undefined;
  if (!sheet) return undefined;
  const held = cellsOf(workbook, sheet);
  const kept = resources(workbook).map(({ name, data }) => [name, record(data)?.[sheet.id!]] as const).filter(([, data]) => data !== undefined);
  const formulas = new Map<string, string>();
  const gather = (block: Block, at: string) => {
    const cells: Json = {};
    for (const [row, columns] of inSpan(sheet.cellData, block.startRow, block.endRow)) {
      for (const [column, cell] of inSpan(columns, block.startColumn, block.endColumn)) {
        const { f, ...rest } = held(row, column, cell as Json);
        const place = `${at}${row - block.startRow}:${column - block.startColumn}`;
        if (f) formulas.set(place, f);
        cells[place] = rest;
      }
    }
    return cells;
  };
  if (binding.kind !== "sheet.range") {
    const { cellData: _cells, scrollTop: _top, scrollLeft: _left, zoomRatio: _zoom, ...rest } = sheet as Json;
    return { rest: { ...rest, cells: gather(whole({}), ""), resources: kept }, formulas };
  }
  return { formulas, rest: (binding.ranges as Partial<Block>[] ?? []).map((range, index) => {
    const block = whole(range);
    return {
      rows: Math.min(block.endRow + 1, sheet.rowCount ?? Infinity) - block.startRow,
      columns: Math.min(block.endColumn + 1, sheet.columnCount ?? Infinity) - block.startColumn,
      rowData: [...inSpan(sheet.rowData, block.startRow, block.endRow)].map(([row, data]) => [row - block.startRow, data]),
      columnData: [...inSpan(sheet.columnData, block.startColumn, block.endColumn)].map(([column, data]) => [column - block.startColumn, data]),
      cells: gather(block, `${index}/`), merges: besides((sheet.mergeData ?? []).map((merge) => ({ ranges: [merge] })), block),
      resources: kept.map(([name, data]) => [name, besides(data, block)] as const).filter(([, data]) => data.length),
    };
  }) };
}

/* ---- documents ---- */

const segmentOf = (document: IDocumentData, segment: string): IDocumentBody | undefined => !segment ? document.body
  : document.headers?.[segment]?.body ?? document.footers?.[segment]?.body ?? (document as { notes?: Record<string, { body?: IDocumentBody }> }).notes?.[segment]?.body;
const HEADER_FOOTER = ["defaultHeaderId", "defaultFooterId", "firstPageHeaderId", "firstPageFooterId", "evenPageHeaderId", "evenPageFooterId"] as const;

/** A stretch of a document's text with the objects in it and what the document keeps for them. */
function stretch(document: IDocumentData, body: IDocumentBody, start: number, end: number) {
  const slice = getBodySlice(body, start, end);
  const ids = idsIn([slice.customBlocks, slice.tables, slice.customRanges, (slice as unknown as Json).blockRanges, (slice as unknown as Json).columnGroups]);
  const named = (kept: Record<string, unknown> | undefined) => Object.fromEntries(Object.entries(kept ?? {}).filter(([id]) => ids.has(id)));
  return { slice, drawings: named(document.drawings), tables: named(document.tableSource), linked: linked(document, ids) };
}

function inDocument(document: IDocumentData, objectId: string): unknown {
  const [kind, segment = "", ...rest] = decoded(objectId);
  const body = segmentOf(document, segment);
  if (!body) return undefined;
  if (kind === "section") {
    const breaks = getTopLevelSectionBreaks(body);
    const at = breaks.findIndex((entry) => entry.sectionId === rest[0]);
    if (at < 0) return undefined;
    const around = HEADER_FOOTER.map((key) => resolveSectionHeaderFooterReference(document.documentStyle, breaks, at, key).segmentId).filter((id): id is string => Boolean(id));
    return { body: stretch(document, body, at === 0 ? 0 : breaks[at - 1].startIndex + 1, breaks[at].startIndex + 1), around: around.map((id) => segmentOf(document, id)) };
  }
  if (kind === "paragraph") {
    const paragraph = body.paragraphs?.find((entry) => entry.paragraphId === rest[0]);
    return paragraph && stretch(document, body, getParagraphContentStartOffset(body, paragraph), paragraph.startIndex + 1);
  }
  if (kind !== "entity") return undefined;
  const [type, id] = rest;
  const spans: Record<string, () => [number, number] | undefined> = {
    table: () => { const found = body.tables?.find((entry) => entry.tableId === id); return found && [found.startIndex, found.endIndex]; },
    "custom-range": () => { const found = body.customRanges?.find((entry) => entry.rangeId === id); return found && [found.startIndex, found.endIndex + 1]; },
    "block-range": () => { const found = (body as { blockRanges?: { blockId: string; startIndex: number; endIndex: number }[] }).blockRanges?.find((entry) => entry.blockId === id); return found && [found.startIndex, found.endIndex + 1]; },
    "column-group": () => { const found = (body as { columnGroups?: { columnGroupId: string; startIndex: number; endIndex: number }[] }).columnGroups?.find((entry) => entry.columnGroupId === id); return found && [found.startIndex, found.endIndex + 1]; },
  };
  const span = (spans[type] ?? (() => { const found = body.customBlocks?.find((entry) => entry.blockId === id); return found && [found.startIndex, found.startIndex + 1] as [number, number]; }))();
  return span && stretch(document, body, ...span);
}

/* ---- presentations, whiteboards and smart tables ---- */

/** An element with what is grouped under it, as the document keeps them on one page. */
function element(snapshot: unknown, elements: Json | undefined, id: string) {
  const found = elements?.[id];
  if (!found) return undefined;
  const under = Object.values(elements!).filter((entry) => record(entry)?.groupId === id || record(entry)?.parentId === id);
  return { found, under, linked: linked(snapshot, idsIn([found, under])) };
}
function inSlides(deck: Json, objectId: string): unknown {
  const [kind, ...rest] = decoded(objectId);
  if (objectId === "master-view") return { masters: deck.masterPages, layouts: deck.layoutPages };
  const pages = (name: string) => record(deck[name]) as Record<string, Json> | undefined;
  if (kind === "page") {
    const page = pages("slides")?.[rest[0]];
    const transition = record(deck.slideTransitionRefs)?.[rest[0]];
    return page && { page, transition, linked: linked(deck, idsIn(page.elements)) };
  }
  if (kind !== "element") return undefined;
  const [type, page, id] = rest;
  const from = type === "master" ? "masterPages" : type === "layout" ? "layoutPages" : "slides";
  return element(deck, record(pages(from)?.[page]?.elements), id);
}
function inBoard(board: Json, objectId: string): unknown {
  const [kind, page, id] = decoded(objectId);
  return kind === "element" ? element(board, record((record(board.pages) as Record<string, Json> | undefined)?.[page]?.elements), id) : undefined;
}
function inBase(base: Json, objectId: string): unknown {
  const [kind, tableId, id] = decoded(objectId);
  if (kind === "dashboard") { const found = linked(base, new Set([tableId])); return Object.keys(found).length ? found : undefined; }
  const table = (record(base.tables) as Record<string, Json> | undefined)?.[tableId];
  if (!table) return undefined;
  const fields = record(table.fields) as Record<string, Json> | undefined;
  const records = (record(table.records) ?? {}) as Record<string, Json>;
  const rows = (record(table.rowIndex) ?? {}) as Record<string, number>;
  const columns = (record(table.colIndex) ?? {}) as Record<string, number>;
  const cells = table.cellData as Record<number, Record<number, unknown>> | undefined;
  // A table keeps the values of some kinds of cells apart, under ids that the cells hold.
  const apart = Object.values(record(table.resources) ?? {}).map((kept) => record(kept) ?? {});
  const valueOf = (row: string, field: string): unknown => {
    const cell = cells?.[rows[row]]?.[columns[field]];
    const held = [record(records[row]?.values)?.[field], cell];
    const named = held.map((value) => typeof value === "string" ? value : record(value)?.v).filter((value): value is string => typeof value === "string");
    return [...held, ...named.flatMap((value) => apart.map((kept) => kept[value]).filter((value1) => value1 !== undefined))];
  };
  if (kind === "table") {
    const { rowIndex: _rows, rowId: _rowId, ...kept } = table;
    return { ...kept, name: table.name };
  }
  if (kind === "view") return record(table.views)?.[id];
  if (kind === "field") return fields?.[id] && { field: fields[id], values: Object.fromEntries(Object.keys(records).map((row) => [row, valueOf(row, id)])) };
  if (kind === "record") return records[id] && Object.fromEntries(Object.keys(fields ?? {}).map((field) => [field, valueOf(id, field)]));
  return undefined;
}

/** What the content holds inside a part, in a form that can be compared; `undefined` when it holds it no more. */
export function heldIn(snapshot: unknown, binding: Binding): { text: string; formulas: Map<string, string> } | undefined {
  if (binding.kind === "sheet" || binding.kind.startsWith("sheet.")) {
    const held = inSheet(snapshot as IWorkbookData, binding);
    return held && { text: JSON.stringify(canonical(held.rest)), formulas: held.formulas };
  }
  const objectId = binding.objectId ?? "";
  const held = binding.kind.startsWith("doc.") ? inDocument(snapshot as IDocumentData, objectId)
    : binding.kind.startsWith("slide.") ? inSlides(snapshot as Json, objectId)
      : binding.kind.startsWith("base.") ? inBase(snapshot as Json, objectId)
        : binding.kind.startsWith("board.") ? inBoard(snapshot as Json, objectId) : undefined;
  return held === undefined ? undefined : { text: JSON.stringify(canonical(held)), formulas: new Map() };
}

/** Whether a part holds after a change what it held before it, its formulas followed to where their cells are now. */
export function unchanged(before: unknown, after: unknown, was: Binding, is: Binding, operations: readonly Operation[]): boolean {
  const [left, right] = [heldIn(before, was), heldIn(after, is)];
  if (!left || !right) return left === right;
  return left.text === right.text && left.formulas.size === right.formulas.size
    && [...left.formulas].every(([place, formula]) => { const now = right.formulas.get(place); return now !== undefined && sameFormula(formula, now, was.subUnitId!, before as IWorkbookData, operations, after as IWorkbookData); });
}

/** Whether the content holds nothing any more where a part was: its sheet, its slide or its record is gone. */
export const gone = (content: unknown, binding: Binding) => heldIn(content, binding) === undefined;
