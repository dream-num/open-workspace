import { CellValueType, type ICellData, type IRange, type IWorkbookData } from "@univerjs/core";
import type { IChartSnapshot } from "@univerjs-pro/engine-chart";
import type { IChartSourceHeaderTitle } from "@univerjs-pro/engine-chart";
import { quoteForText, type AddPassage } from "./knowledge.ts";
import { savedResource, visibleSheets } from "./knowledge-comments.ts";
import { parsedReference, savedDefinedNames } from "./tools/ranges.ts";
import { columnName } from "./tools/sheets.ts";

export const visibleCell = (cell?: ICellData) => typeof cell?.p?.body?.dataStream === "string" ? cell.p.body.dataStream :
  cell?.v == null ? undefined : cell.t === CellValueType.BOOLEAN ? String(Boolean(Number(cell.v))) : String(cell.v);

export function indexCell(sheetId: string, row: number, column: number, cell: ICellData | undefined, add: AddPassage) {
  const visible = visibleCell(cell);
  const quote = quoteForText(visible);
  add({ kind: "cell", sheetId, row, column, ...(quote ? { quote } : {}) }, visible);
  if (typeof cell?.f === "string") {
    const formulaQuote = quoteForText(cell.f);
    add({ kind: "cell", sheetId, row, column, ...(formulaQuote ? { quote: formulaQuote } : {}) }, cell.f, "formula");
  }
}

type SourceRange = { unitId: string; subUnitId: string; range: IRange };
type Header = IChartSourceHeaderTitle | { type: "reference"; source: SourceRange };
type Titles = { type: "literals"; values: Record<number, string> } | { type: "references"; values: Record<number, SourceRange> } |
  { type: "mixed"; values: Record<number, Header> };
type ChartSource = { rangeInfo: SourceRange; isRowDirection?: boolean; header?: { band?: { startOffset: number; endOffset: number }; titles?: Titles } } |
  { range: SourceRange; header?: Header }[];
type SavedChart = Pick<IChartSnapshot, "id" | "style"> & { rangeInfo?: ChartSource };
const a1 = (r: IRange) => columnName(r.startColumn) + (r.startRow + 1) + ":" + columnName(r.endColumn) + (r.endRow + 1);
const validRange = (r?: IRange) => !!r && [r.startRow, r.endRow, r.startColumn, r.endColumn].every(n => Number.isSafeInteger(n) && n >= 0) &&
  r.startRow <= r.endRow && r.startColumn <= r.endColumn;

export function formulaCell(cell: ICellData) {
  return cell.f != null || cell.si != null || cell.ft != null || !!cell.fd || cell.ref != null || cell.xf != null;
}

export type SheetDependencies = { rows: ChartRows; requiresFullRead?: boolean };
export type ChartRows = Map<string, { startRow: number; endRow: number }[]>;
function chartText(book: IWorkbookData, chart: SavedChart, sheets: ReturnType<typeof visibleSheets>, rows?: ChartRows) {
  function watch(id: string, startRow: number, endRow = startRow) {
    if (!rows) return;
    const bands = rows.get(id) ?? [];
    bands.push({ startRow, endRow });
    rows.set(id, bands);
  }
  const parts = new Set<string>();
  function title(s?: string) { if (typeof s === "string" && s.trim()) parts.add(s.trim()); }
  const titles = chart.style?.titles;
  for (const label of [titles?.title, titles?.subtitle, titles?.xAxisTitle, titles?.yAxisTitle, titles?.rightYAxisTitle, titles?.depthAxisTitle]) title(label?.content);
  function source(item?: SourceRange) {
    if (!item || item.unitId !== book.id || !validRange(item.range)) return;
    const sheet = sheets.get(item.subUnitId);
    if (!sheet) return;
    title(sheet.name + "!" + a1(item.range));
    return sheet;
  }
  function header(h?: Header) {
    if (h?.type === "literal") title(h.value);
    if (h?.type === "reference") {
      const sheet = source(h.source);
      if (sheet) watch(h.source.subUnitId, h.source.range.endRow);
      title(visibleCell(sheet?.cellData?.[h.source.range.endRow]?.[h.source.range.endColumn]));
    }
  }
  const ranges = chart.rangeInfo;
  if (Array.isArray(ranges)) {
    for (const item of ranges) { source(item?.range); header(item?.header); }
  } else if (ranges?.rangeInfo) {
    const sheet = source(ranges.rangeInfo), { range } = ranges.rangeInfo;
    const { band, titles } = ranges.header ?? {};
    if (sheet && band && Number.isSafeInteger(band.endOffset) && band.endOffset >= 0) {
      const horizontal = ranges.isRowDirection;
      const row = range.startRow + band.endOffset, column = range.startColumn + band.endOffset;
      // Read populated header cells only. A reference can span the full worksheet.
      const data = sheet.cellData ?? {};
      const addHeader = (index: number, cell?: ICellData) => {
        if (!titles?.values || !(index in titles.values)) title(visibleCell(cell));
      };
      if (horizontal && column <= range.endColumn) {
        watch(ranges.rangeInfo.subUnitId, range.startRow, range.endRow);
        for (const [key, cells] of Object.entries(data)) {
          const i = Number(key);
          if (i >= range.startRow && i <= range.endRow) addHeader(i - range.startRow, cells?.[column]);
        }
      } else if (!horizontal && row <= range.endRow) {
        watch(ranges.rangeInfo.subUnitId, row);
        for (const [key, cell] of Object.entries(data[row] ?? {})) {
          const i = Number(key);
          if (i >= range.startColumn && i <= range.endColumn) addHeader(i - range.startColumn, cell);
        }
      }
    }
    if (titles?.type === "literals") for (const value of Object.values(titles.values)) title(value);
    if (titles?.type === "references") for (const item of Object.values(titles.values)) {
      const sheet = source(item);
      if (sheet) {
        watch(item.subUnitId, item.range.endRow);
        title(visibleCell(sheet.cellData?.[item.range.endRow]?.[item.range.endColumn]));
      }
    }
    if (titles?.type === "mixed") for (const value of Object.values(titles.values)) header(value);
  }
  return [...parts].join("\n");
}

export function sheetCharts(book: IWorkbookData) {
  return savedResource<Record<string, SavedChart[]>>(book, "SHEET_CHART_PLUGIN") ?? {};
}

/** Include empty header cells: a later edit can give an unnamed series its first label. */
export function indexCharts(book: IWorkbookData, add: AddPassage, rows?: ChartRows) {
  const charts = sheetCharts(book);
  const sheets = visibleSheets(book);
  for (const sheetId of sheets.keys()) {
    if (!Array.isArray(charts[sheetId])) continue;
    for (const chart of charts[sheetId]) {
      if (typeof chart?.id === "string" && chart.id) add({ kind: "chart", sheetId, chartId: chart.id }, chartText(book, chart, sheets, rows), "chart");
    }
  }
}

export function indexWorkbook(book: IWorkbookData, add: AddPassage, dependencies?: SheetDependencies) {
  const sheetsByName = new Map<string, string>();
  const sheets = visibleSheets(book);
  for (const [sheetId, sheet] of sheets) {
    if (sheet.name) sheetsByName.set(sheet.name, sheetId);
    for (const [row, cells] of Object.entries(sheet.cellData ?? {})) {
      for (const column of Object.keys(cells ?? {})) {
        if (!Number.isSafeInteger(+row) || +row < 0 || !Number.isSafeInteger(+column) || +column < 0) continue;
        const cell = cells?.[+column];
        // Withdraw cached results once on the first edit. Spill followers can live in a different block.
        if (dependencies && cell && (cell.ref || (formulaCell(cell) && visibleCell(cell) !== undefined))) {
          dependencies.requiresFullRead = true;
        }
        indexCell(sheetId, +row, +column, cell, add);
      }
    }
  }
  indexCharts(book, add, dependencies?.rows);
  for (const name of savedDefinedNames(book)) {
    const parsed = parsedReference(name.formulaOrRefString), sheetId = parsed && sheetsByName.get(parsed.sheet);
    if (!parsed || !sheetId) continue;
    const { top, bottom, left, right } = parsed.block;
    add({ kind: "range", sheetId, startRow: top, endRow: bottom, startColumn: left, endColumn: right },
      name.name + "\n" + name.formulaOrRefString, "namedRange", JSON.stringify(["namedRange", name.id]));
  }
}
