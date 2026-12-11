import type { IWorkbookData } from "@univerjs/core";
import { paramsOf, type CarriedMutation } from "./parts.ts";

/*
 * Where the cells of a workbook go when a change puts in, takes out or moves rows and columns (PP1, decision 0095).
 * Somebody who may not change a protected range still works around it: rows put in above it push it down, and the
 * editors then write the formulas inside it again, with their references moved. The check of a change tells that apart
 * from a change of the range itself by following the references: a formula that says the same of the same cells is
 * unchanged, and any other is not.
 */

type Axis = "row" | "column";
interface Step { sheet: string; axis: Axis; kind: "insert" | "remove" | "move"; start: number; end: number; to: number }
interface Moved { sheet: string; from: Rect; toSheet: string; to: Rect }
interface Rect { startRow: number; endRow: number; startColumn: number; endColumn: number }
export type Operation = { step: Step } | { moved: Moved };

const steps: Record<string, { axis: Axis; kind: Step["kind"] }> = {
  "sheet.mutation.insert-row": { axis: "row", kind: "insert" }, "sheet.mutation.remove-rows": { axis: "row", kind: "remove" }, "sheet.mutation.move-rows": { axis: "row", kind: "move" },
  "sheet.mutation.insert-col": { axis: "column", kind: "insert" }, "sheet.mutation.remove-col": { axis: "column", kind: "remove" }, "sheet.mutation.move-columns": { axis: "column", kind: "move" },
};

const extent = (matrix: unknown): Rect | undefined => {
  const rows = Object.keys((matrix ?? {}) as object).map(Number);
  const columns = [...new Set(Object.values((matrix ?? {}) as Record<string, object>).flatMap((row) => Object.keys(row ?? {}).map(Number)))];
  return rows.length && columns.length ? { startRow: Math.min(...rows), endRow: Math.max(...rows), startColumn: Math.min(...columns), endColumn: Math.max(...columns) } : undefined;
};

/** What a change does to where cells are, in its order. Empty for one that moves none. */
export function operationsOf(mutations: readonly CarriedMutation[]): Operation[] {
  return mutations.flatMap((mutation): Operation[] => {
    const known = steps[mutation.id];
    const params = paramsOf(mutation) as { subUnitId?: string; range?: Rect; sourceRange?: Rect; targetRange?: Rect; from?: { subUnitId: string; value: unknown }; to?: { subUnitId: string; value: unknown } } | undefined;
    if (known && params?.subUnitId) {
      const block = params.sourceRange ?? params.range;
      if (!block) return [];
      const at = (rect: Rect) => known.axis === "row" ? [rect.startRow, rect.endRow] : [rect.startColumn, rect.endColumn];
      const [start, end] = at(block);
      return [{ step: { sheet: params.subUnitId, ...known, start, end, to: params.targetRange ? at(params.targetRange)[0] : start } }];
    }
    if (mutation.id === "sheet.mutation.move-range" && params?.from && params.to) {
      const from = extent(params.from.value);
      const to = extent(params.to.value);
      return from && to ? [{ moved: { sheet: params.from.subUnitId, from, toSheet: params.to.subUnitId, to } }] : [];
    }
    return [];
  });
}

/** Where one row or column goes; `undefined` when it is taken out. */
function after(index: number, { kind, start, end, to }: Step): number | undefined {
  const count = end - start + 1;
  if (kind === "insert") return index >= start ? index + count : index;
  if (kind === "remove") return index < start ? index : index > end ? index - count : undefined;
  if (index >= start && index <= end) return to > end ? to - count + (index - start) : to + (index - start);
  if (index < start) return index >= to ? index + count : index;
  return index < to ? index - count : index;
}
const onAxis = (operations: readonly Operation[], sheet: string, axis: Axis) => operations.flatMap((operation) => "step" in operation && operation.step.sheet === sheet && operation.step.axis === axis ? [operation.step] : []);

/** A stretch of rows or columns as the references to it may be written after the change: where its ends went, or the stretch its parts cover. */
function stretches(start: number, end: number, way: readonly Step[]): [number, number][] {
  let now: [number, number][] = [[start, end]];
  for (const step of way) {
    now = now.flatMap(([from, to]): [number, number][] => {
      if (step.kind !== "remove") {
        const [first, last] = [after(from, step)!, after(to, step)!];
        // A block moved out of a stretch, or into it: the editors keep the stretch, or draw it to where its ends are.
        return step.kind === "move" && (first > last || last - first !== to - from) ? [[Math.min(first, last), Math.max(first, last)], [from, to]] : [[first, last]];
      }
      let [first, last] = [from, to];
      if (first >= step.start && first <= step.end) first = step.end + 1;
      if (last >= step.start && last <= step.end) last = step.start - 1;
      return first > last ? [] : [[after(first, step)!, after(last, step)!]];
    });
  }
  return now;
}

/**
 * Whether a protection still covers what it covered: every row and column of a range that is still there, and beside
 * them the cells between its new ends. A moved row still carries its cells. Only deleted rows or columns disappear.
 */
export function follows(before: readonly Partial<Rect>[], now: readonly Partial<Rect>[], operations: readonly Operation[], sheet: string): boolean {
  const left = [...now];
  return before.every((range) => {
    const axes = ([["row", "startRow", "endRow"], ["column", "startColumn", "endColumn"]] as const).map(([axis, first, last]) => {
      const [start, end] = [range[first], range[last]];
      if (!Number.isFinite(start) || !Number.isFinite(end)) return undefined;
      const way = onAxis(operations, sheet, axis);
      let positions = [[start!, end!]];
      for (const step of way) {
        const next: number[][] = [];
        for (const [lo, hi] of positions) {
          // Each segment moves by one offset. Include the inserted rows within a protected stretch.
          if (step.kind === "insert") {
            next.push([after(lo, step)!, after(hi, step)!]);
            continue;
          }
          const cuts = [lo, ...[step.start, step.end + 1, step.to].filter((at) => at > lo && at <= hi).sort((a, b) => a - b), hi + 1];
          for (let i = 1; i < cuts.length; i++) {
            if (cuts[i] === cuts[i - 1]) continue;
            const first = after(cuts[i - 1], step);
            const last = after(cuts[i] - 1, step);
            if (first !== undefined && last !== undefined) next.push([first, last]);
          }
        }
        positions = next.sort(([a], [b]) => a - b);
      }
      return { first, last, start: positions[0]?.[0], end: positions.at(-1)?.[1], gone: positions.length === 0 };
    });
    if (axes.some((axis) => axis?.gone)) return true;
    const at = left.findIndex((next) => axes.every((axis) => !axis || (Number(next[axis.first]) === axis.start && Number(next[axis.last]) === axis.end)));
    if (at < 0) return false;
    left.splice(at, 1);
    return true;
  }) && left.length === 0;
}

/* ---- formulas ---- */

const REFERENCE = /"(?:[^"]|"")*"|(?:(?:'(?:[^']|'')+'|[\p{L}\p{N}_.]+)!)?(?:\$?[A-Za-z]{1,3}\$?\d+(?::\$?[A-Za-z]{1,3}\$?\d+)?|\$?[A-Za-z]{1,3}:\$?[A-Za-z]{1,3}|\$?\d+:\$?\d+)(?![\p{L}\p{N}_(])|#REF!/gu;
const columnAt = (letters: string) => [...letters.toUpperCase()].reduce((index, letter) => index * 26 + letter.charCodeAt(0) - 64, 0) - 1;
const columnName = (index: number) => { let name = ""; for (let rest = index + 1; rest > 0; rest = Math.floor((rest - 1) / 26)) name = String.fromCharCode(65 + (rest - 1) % 26) + name; return name; };

interface Corner { row?: number; column?: number; rowFixed: boolean; columnFixed: boolean }
interface Reference { sheet: string | undefined; corners: Corner[] }
function reference(text: string): Reference | undefined {
  const at = text.lastIndexOf("!");
  if (text.startsWith("\"") || text === "#REF!") return undefined;
  const sheet = at < 0 ? undefined : text.slice(0, at).replace(/^'|'$/g, "").replaceAll("''", "'");
  const corners = text.slice(at + 1).split(":").map((corner) => {
    const [, columnFixed, letters, rowFixed, digits] = /^(\$?)([A-Za-z]*)(\$?)(\d*)$/.exec(corner) ?? [];
    return { ...(letters ? { column: columnAt(letters) } : {}), ...(digits ? { row: Number(digits) - 1 } : {}), columnFixed: Boolean(columnFixed), rowFixed: Boolean(rowFixed) || (!letters && Boolean(columnFixed)) };
  });
  return { sheet, corners };
}

interface Cell { f?: string | null; si?: string | null }
type Cells = Record<number, Record<number, Cell | undefined> | undefined>;

/** A sheet's formulas as each cell has it: one written once for several cells is told for each, with its references moved to it. */
export function formulasOf(cells: Cells | undefined) {
  let shared: Map<string, { row: number; column: number; f: string }> | undefined;
  return (row: number, column: number): string | undefined => {
    const cell = cells?.[row]?.[column];
    if (cell?.f) return cell.f;
    if (!cell?.si) return undefined;
    if (!shared) {
      shared = new Map();
      for (const [r, columns] of Object.entries(cells ?? {})) for (const [c, source] of Object.entries(columns ?? {})) {
        if (source?.si && source.f && !shared.has(source.si)) shared.set(source.si, { row: Number(r), column: Number(c), f: source.f });
      }
    }
    const from = shared.get(cell.si);
    return from?.f.replace(REFERENCE, (text) => {
      const found = reference(text);
      if (!found) return text;
      const prefix = text.slice(0, text.lastIndexOf("!") + 1);
      return prefix + found.corners.map((corner) => `${corner.column === undefined ? "" : (corner.columnFixed ? "$" : "") + columnName(corner.column + (corner.columnFixed ? 0 : column - from.column))}${
        corner.row === undefined ? "" : (corner.rowFixed ? "$" : "") + (corner.row + 1 + (corner.rowFixed ? 0 : row - from.row))}`).join(":");
    });
  };
}

/** Whether a formula after a change says what it said before it, of the same cells where they are now. */
export function sameFormula(before: string, now: string, sheet: string, workbook: IWorkbookData, operations: readonly Operation[], updated: IWorkbookData): boolean {
  if (before === now && !operations.length && !before.includes("!")) return true;
  const [left, right] = [before, now].map((text) => ({ rest: text.split(REFERENCE).join("\u0000").toUpperCase(), found: text.match(REFERENCE) ?? [] }));
  if (left.rest !== right.rest || left.found.length !== right.found.length) return false;
  const named = (book: IWorkbookData, name: string | undefined) => name === undefined ? sheet : Object.values(book.sheets ?? {}).find((entry) => entry.name?.toUpperCase() === name.toUpperCase())?.id;
  return left.found.every((text, index) => {
    const other = right.found[index];
    const was = reference(text);
    const is = reference(other);
    if (!was) return text === other;
    const on = named(workbook, was.sheet);
    if (!on) return text === other && !named(updated, is?.sheet);
    const rows = was.corners.map((corner) => corner.row).filter((row) => row !== undefined);
    const columns = was.corners.map((corner) => corner.column).filter((column) => column !== undefined);
    const along = (at: number[], axis: Axis) => at.length && on ? stretches(Math.min(...at), Math.max(...at), onAxis(operations, on, axis)) : undefined;
    const [down, across] = [along(rows, "row"), along(columns, "column")];
    if (!is) return other === "#REF!" && (down?.length === 0 || across?.length === 0);
    if (was.corners.length !== is.corners.length || was.corners.some((corner, at) => corner.rowFixed !== is.corners[at].rowFixed || corner.columnFixed !== is.corners[at].columnFixed)) return false;
    const fits = (possible: [number, number][] | undefined, at: (number | undefined)[]) => !possible || possible.some(([first, last]) => Math.min(...at as number[]) === first && Math.max(...at as number[]) === last);
    const nowRows = is.corners.map((corner) => corner.row);
    const nowColumns = is.corners.map((corner) => corner.column);
    if (named(updated, is.sheet) === on && fits(down, nowRows) && fits(across, nowColumns)) return true;
    // A block of cells somebody cut and pasted: what pointed into it points to where it is now.
    return operations.some((operation) => {
      if (!("moved" in operation) || operation.moved.sheet !== on || operation.moved.toSheet !== named(updated, is.sheet) || !rows.length || !columns.length) return false;
      const { from, to } = operation.moved;
      return rows.every((row) => row >= from.startRow && row <= from.endRow) && columns.every((column) => column >= from.startColumn && column <= from.endColumn)
        && is.corners.every((corner, at) => corner.row === was.corners[at].row! + to.startRow - from.startRow && corner.column === was.corners[at].column! + to.startColumn - from.startColumn);
    });
  });
}
