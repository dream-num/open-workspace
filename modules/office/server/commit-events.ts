import { CellValueType, type ICellData, type IMutationInfo, type IRange, type IWorkbookData } from "@univerjs/core";
import { RichTextEditingMutation } from "@univerjs/docs";
import { adjustRangeOnMutation, InsertColMutation, InsertRowMutation, MoveColsMutation, MoveRangeMutation, MoveRowsMutation,
  RemoveColMutation, RemoveRowMutation, RemoveSheetMutation, SetRangeValuesMutation, type IMoveRangeMutationParams, type MutationsAffectRange } from "@univerjs/sheets";
import { AddSlidePageMutation, RemoveSlidePageMutation } from "@univerjs-pro/slides";
import { officeEvents } from "./tools/events.ts";
import { parsedReference, savedDefinedNames } from "./tools/ranges.ts";

const addChart = "sheet.mutation.insert-chart";
const removeChart = "sheet.mutation.remove-chart";
const observed = new Set([SetRangeValuesMutation.id, addChart, AddSlidePageMutation.id, RichTextEditingMutation.id]);
const structure = new Set([InsertRowMutation.id, InsertColMutation.id, RemoveRowMutation.id, RemoveColMutation.id, RemoveSheetMutation.id,
  MoveRowsMutation.id, MoveColsMutation.id]);
export const hasCommitEvent = (mutations: readonly { id: string }[]) => mutations.some(({ id }) => observed.has(id));

type Rows = Map<number, Set<number>>;
type Rectangle = { startRow: number; endRow: number; startColumn: number; endColumn: number };
interface Notice { type: string; key?: string[]; data: Record<string, unknown> }

function addCell(rows: Rows, row: number, column: number) {
  const columns = rows.get(row);
  if (columns) columns.add(column);
  else rows.set(row, new Set([column]));
}

function moveEdits(sheets: Map<string, Rows>, mutation: IMutationInfo<MutationsAffectRange>) {
  const move = mutation.id === MoveRangeMutation.id ? mutation.params as IMoveRangeMutationParams : undefined;
  const affected = move ? [move.from.subUnitId, move.to.subUnitId] : [(mutation.params as { subUnitId: string }).subUnitId];
  const shifted = new Map<string, Rows>();
  const contains = (range: IRange, row: number, column: number) => row >= range.startRow && row <= range.endRow && column >= range.startColumn && column <= range.endColumn;
  for (const sheet of new Set(affected)) {
    const rows = sheets.get(sheet);
    if (!rows) continue;
    for (const [row, columns] of rows) for (const column of columns) {
      let target = sheet, r = row, c = column;
      if (move) {
        if (sheet === move.from.subUnitId && contains(move.fromRange, row, column)) {
          target = move.to.subUnitId;
          r += move.toRange.startRow - move.fromRange.startRow;
          c += move.toRange.startColumn - move.fromRange.startColumn;
        } else if (sheet === move.to.subUnitId && contains(move.toRange, row, column)) continue;
      } else {
        const cell = adjustRangeOnMutation({ startRow: row, endRow: row, startColumn: column, endColumn: column }, mutation);
        if (!cell) continue;
        r = cell.startRow;
        c = cell.startColumn;
      }
      const positions = shifted.get(target) ?? new Map<number, Set<number>>();
      addCell(positions, r, c);
      shifted.set(target, positions);
    }
    sheets.delete(sheet);
  }
  for (const [sheet, rows] of shifted) sheets.set(sheet, rows);
}

/** Coalesce adjacent cells without enclosing untouched holes in a sparse paste. */
function rectangles(rows: Rows): Rectangle[] {
  const result: Rectangle[] = [];
  let previous = new Map<string, Rectangle>();
  for (const [row, columns] of [...rows].sort(([a], [b]) => a - b)) {
    const next = new Map<string, Rectangle>();
    const ordered = [...columns].sort((a, b) => a - b);
    for (let index = 0; index < ordered.length; index++) {
      const startColumn = ordered[index];
      while (ordered[index + 1] === ordered[index] + 1) index++;
      const endColumn = ordered[index];
      const key = `${startColumn}-${endColumn}`;
      let range = previous.get(key);
      if (range && range.endRow + 1 === row) range.endRow = row;
      else {
        range = { startRow: row, endRow: row, startColumn, endColumn };
        result.push(range);
      }
      next.set(key, range);
    }
    previous = next;
  }
  return result;
}

// The SDK uses a number for booleans too. Rich text carries the displayed text in the document body.
function value(cell?: ICellData) {
  if (cell?.p?.body?.dataStream !== undefined) return cell.p.body.dataStream.replace(/\r\n$/, "");
  if (cell?.v == null) return null;
  if (cell.t === CellValueType.BOOLEAN) return Boolean(Number(cell.v));
  return cell.v;
}

function rangeNames(snapshot: IWorkbookData, sheetId: string, ranges: Rectangle[]) {
  const name = snapshot.sheets[sheetId]?.name;
  return savedDefinedNames(snapshot).filter(({ formulaOrRefString }) => {
    const target = parsedReference(formulaOrRefString);
    return target && target.sheet === name && ranges.some((r) =>
      r.startRow <= target.block.bottom && r.endRow >= target.block.top &&
      r.startColumn <= target.block.right && r.endColumn >= target.block.left);
  }).map(({ id }) => id).sort();
}

type CellPatch = Record<string, Record<string, ICellData | null>>;
interface Params {
  subUnitId?: string; chartId?: string; slide?: { id?: string }; actions?: unknown[];
  cellValue?: CellPatch; sourceFormulaData?: CellPatch;
}

/** Interpret the SDK's transformed, committed mutations. A draft never enters this projection. */
export async function commitNotices(file: string, revision: number, mutations: readonly IMutationInfo[],
  workbook: (revision: number) => Promise<IWorkbookData>): Promise<Notice[]> {
  const sheets = new Map<string, Rows>();
  const charts = new Map<string, Set<string>>();
  const slides = new Set<string>();
  let body = false;
  for (const mutation of mutations) {
    const { id, params } = mutation;
    const p = params as Params | undefined;
    if (!p) continue;
    const sheet = p.subUnitId;
    if (id === SetRangeValuesMutation.id && sheet && p.cellValue) {
      const rows = sheets.get(sheet) ?? new Map<number, Set<number>>();
      for (const [row, cells] of Object.entries(p.cellValue)) {
        if (!cells) continue;
        for (const [column, patch] of Object.entries(cells)) {
          if (p.sourceFormulaData?.[row]?.[column]) continue;
          if (patch !== null && (!patch || patch.f || patch.si || !("v" in patch || "p" in patch))) continue;
          const r = Number(row), c = Number(column);
          if (Number.isSafeInteger(r) && r >= 0 && Number.isSafeInteger(c) && c >= 0) addCell(rows, r, c);
        }
      }
      if (rows.size) sheets.set(sheet, rows);
    } else if (sheets.size && (structure.has(id) || id === MoveRangeMutation.id)) {
      // A later mutation in the same revision can move or remove an earlier write.
      moveEdits(sheets, mutation as IMutationInfo<MutationsAffectRange>);
    } else if (id === addChart && sheet && p.chartId) {
      const ids = charts.get(sheet) ?? new Set<string>();
      ids.add(p.chartId);
      charts.set(sheet, ids);
    } else if (id === removeChart && p.chartId) {
      for (const ids of charts.values()) ids.delete(p.chartId);
    }
    else if (id === AddSlidePageMutation.id && p.slide?.id) slides.add(p.slide.id);
    else if (id === RemoveSlidePageMutation.id && p.subUnitId) slides.delete(p.subUnitId);
    else if (id === RichTextEditingMutation.id && p.actions?.length) {
      // JSONX paths are strings or nested operation lists; inserted text is inside the operation object.
      const touchesBody = (part: unknown): boolean => part === "body" || (Array.isArray(part) && part.some(touchesBody));
      if (touchesBody(p.actions)) body = true;
    }
  }
  const notices: Notice[] = [];
  const commit = { id: file, revision };
  for (const [sheetId, ids] of charts) for (const chartId of ids) {
    notices.push({ type: officeEvents.chartAdded.type, key: [sheetId, chartId], data: { ...commit, sheetId, chartId } });
  }
  for (const pageId of slides) notices.push({ type: officeEvents.pageAdded.type, key: [pageId], data: { ...commit, pageId } });
  if (body) notices.push({ type: officeEvents.contentEdited.type, data: commit });
  if (!sheets.size) return notices;
  const before = await workbook(revision - 1);
  const after = await workbook(revision);
  for (const [sheetId, edited] of sheets) {
    if (!after.sheets[sheetId]) continue;
    const changed: Rows = new Map();
    for (const [row, columns] of edited) for (const column of columns) {
      const old = before.sheets[sheetId]?.cellData?.[row]?.[column];
      const current = after.sheets[sheetId]?.cellData?.[row]?.[column];
      if (value(old) !== value(current)) addCell(changed, row, column);
    }
    for (const [type, rows] of [[officeEvents.rangeEdited.type, edited], [officeEvents.rangeChanged.type, changed]] as const) {
      if (!rows.size) continue;
      const ranges = rectangles(rows);
      notices.push({ type, key: [sheetId], data: { ...commit, sheetId, ranges, namedRangeIds: rangeNames(after, sheetId, ranges) } });
    }
  }
  return notices;
}
