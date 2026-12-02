import { CellValueType, type CellValue, type IWorkbookData } from "@univerjs/core";
import type { FUniver } from "@univerjs/core/facade";
import { columnName, SheetError, type Cell, type Workbook } from "./sheets.ts";

/*
 * The parts of a spreadsheet that keep their place through edits, for whatever binds to a sheet's data (SITE-04; the
 * first reader is modules/sites, through the office.range.* capabilities). A cell address drifts: a row inserted above
 * A5:C20 moves the data to A6:C21. A named range and a table do not: the spreadsheet moves them with rows and
 * columns inserted or deleted, and each has an id that stays when it or its worksheet is renamed. So a range is named
 * here by ids alone, the worksheet's and the named range's or the table's, and is looked up again at every call; one
 * that was deleted is said to be missing, never guessed at.
 *
 * Its first row is its headers and the rows below are its records. A record is added after the last row, and the
 * named range or the table grows to hold it, in the same change.
 */

type Worksheet = ReturnType<Workbook["getActiveSheet"]>;

/** A named range or a table of a worksheet, by ids. Exactly one of `name` and `table` is given. */
export interface RangeTarget { sheet: string; name?: string; table?: string }
export interface RangeMissing { state: "missing"; missing: "sheet" | "name" | "table" }
export interface RangeView {
  state: "found";
  sheet: { id: string; name: string };
  /** Where it is now, such as A3:C5: for a person to read, never to keep. */
  range: string;
  /** Its first row, as text. */
  headers: string[];
  /** The rows below, top to bottom, formulas worked out. */
  rows: Cell[][];
}
export interface RangeAppended extends Omit<RangeView, "state" | "rows"> {
  state: "appended";
  /** The row the record is in, as people count rows. */
  row: number;
  /** The record as it was written, by header; a header it gave no value for is `null`. */
  record: Record<string, Cell>;
}
/** A record tried without saving: the range as it would be with it, formulas worked out, and the record as it would be written. */
export interface RangeTried extends Omit<RangeView, "state"> {
  state: "tried";
  /** The row the record would be in, as people count rows. */
  row: number;
  /** The record by header, as it would be written and worked out: a column it takes a formula in holds the formula's result. */
  record: Record<string, Cell>;
}
export interface RangeList {
  sheets: { id: string; name: string }[];
  /** `sheet` and `range` are `null` for a name that is not a block of cells of one worksheet, such as a formula. */
  names: { id: string; name: string; sheet: string | null; range: string | null }[];
  tables: { id: string; name: string; sheet: string; range: string }[];
}

/** A read answers at most this many cells: a binding is a list, not a copy of a workbook. */
export const MOST_RANGE_CELLS = 200_000;

interface Block { top: number; left: number; bottom: number; right: number }
const a1 = ({ top, left, bottom, right }: Block) => `${columnName(left)}${top + 1}:${columnName(right)}${bottom + 1}`;
const columnIndex = (letters: string) => [...letters].reduce((sum, letter) => sum * 26 + letter.charCodeAt(0) - 64, 0) - 1;

interface DefinedName { id: string; name: string; formulaOrRefString: string }

/**
 * The workbook's named ranges with their ids, as the workbook keeps them. The Facade names a defined name by its name
 * alone, which changes when someone renames it; the id that stays is in the workbook's own record of them.
 */
function definedNames(workbook: Workbook): DefinedName[] {
  return savedDefinedNames(workbook.save());
}

export function savedDefinedNames(workbook: Pick<IWorkbookData, "resources">): DefinedName[] {
  const kept = workbook.resources?.find((resource) => resource.name === "SHEET_DEFINED_NAME_PLUGIN")?.data;
  if (!kept) return [];
  try {
    return Object.values(JSON.parse(kept) as Record<string, DefinedName>).filter((entry) =>
      entry && typeof entry.id === "string" && typeof entry.name === "string" && typeof entry.formulaOrRefString === "string");
  } catch {
    return [];
  }
}

/** Reads `'Catalog 2'!$A$3:$C$5` as a worksheet's name and a block, or `undefined` for anything else, such as a formula. */
export function parsedReference(reference: string): { sheet: string; block: Block } | undefined {
  const at = reference.lastIndexOf("!");
  if (at < 1) return undefined;
  const prefix = reference.slice(0, at);
  const sheet = /^'.*'$/.test(prefix) ? prefix.slice(1, -1).replaceAll("''", "'") : prefix;
  const cells = /^\$?([A-Z]{1,3})\$?([1-9]\d{0,6})(?::\$?([A-Z]{1,3})\$?([1-9]\d{0,6}))?$/.exec(reference.slice(at + 1));
  if (!cells || !sheet) return undefined;
  const [, fromColumn, fromRow, toColumn = fromColumn, toRow = fromRow] = cells;
  const rows = [Number(fromRow) - 1, Number(toRow) - 1], columns = [columnIndex(fromColumn), columnIndex(toColumn)];
  return { sheet, block: { top: Math.min(...rows), bottom: Math.max(...rows), left: Math.min(...columns), right: Math.max(...columns) } };
}

/** A worksheet's name as a reference writes it, and a block with every part fixed: `'Catalog 2'!$A$3:$C$6`. */
const reference = (sheet: string, { top, left, bottom, right }: Block) =>
  `${/^[A-Za-z_][A-Za-z0-9_.]*$/.test(sheet) ? sheet : `'${sheet.replaceAll("'", "''")}'`}!$${columnName(left)}$${top + 1}:$${columnName(right)}$${bottom + 1}`;

const tableBlock = (range: { startRow: number; endRow: number; startColumn: number; endColumn: number }): Block =>
  ({ top: range.startRow, bottom: range.endRow, left: range.startColumn, right: range.endColumn });

/** What a workbook offers to bind to. */
export function listRanges(workbook: Workbook): RangeList {
  const sheets = workbook.getSheets().map((sheet) => ({ id: sheet.getSheetId(), name: sheet.getSheetName() }));
  const names = definedNames(workbook).map(({ id, name, formulaOrRefString }) => {
    const parsed = parsedReference(formulaOrRefString);
    const sheet = parsed && sheets.find((entry) => entry.name === parsed.sheet);
    return { id, name, sheet: sheet?.id ?? null, range: parsed && sheet ? a1(parsed.block) : null };
  });
  const tables = workbook.getTableList().map((table) => ({ id: table.id, name: table.name, sheet: table.subUnitId, range: a1(tableBlock(table.range)) }));
  return { sheets, names, tables };
}

interface Located { sheet: Worksheet; block: Block; name?: DefinedName }

/** Where a target is now, or what of it is gone. */
function located(workbook: Workbook, target: RangeTarget): Located | RangeMissing {
  if ((target.name === undefined) === (target.table === undefined)) throw new SheetError("Name the range by `name`, a named range's id, or by `table`, a table's id: one of the two.");
  const sheet = workbook.getSheetBySheetId(target.sheet);
  if (!sheet) return { state: "missing", missing: "sheet" };
  let block: Block | undefined;
  let name: DefinedName | undefined;
  if (target.table !== undefined) {
    const table = workbook.getTableInfo(target.table);
    if (!table || table.subUnitId !== target.sheet) return { state: "missing", missing: "table" };
    block = tableBlock(table.range);
  } else {
    name = definedNames(workbook).find((entry) => entry.id === target.name);
    const parsed = name && parsedReference(name.formulaOrRefString);
    // A name that was deleted, lost its cells (#REF!) or was pointed at another worksheet no longer is the range bound.
    if (!parsed || parsed.sheet !== sheet.getSheetName()) return { state: "missing", missing: "name" };
    block = parsed.block;
  }
  // What reaches past the sheet's edge ends at the edge.
  const bottom = Math.min(block.bottom, sheet.getMaxRows() - 1), right = Math.min(block.right, sheet.getMaxColumns() - 1);
  if (block.top > bottom || block.left > right) return { state: "missing", missing: target.table !== undefined ? "table" : "name" };
  return { sheet, block: { ...block, bottom, right }, ...(name ? { name } : {}) };
}

/** The values of a block, row by row. A cell that holds true or false stores it as 1 or 0 and says so in its type. */
function values(sheet: Worksheet, { top, left, bottom, right }: Block): Cell[][] {
  return sheet.getRange(top, left, bottom - top + 1, right - left + 1).getCellDatas().map((line) => line.map((cell): Cell => {
    const value = cell?.v ?? null;
    return cell?.t === CellValueType.BOOLEAN ? Boolean(Number(value)) : value;
  }));
}
const headersOf = (sheet: Worksheet, block: Block) => values(sheet, { ...block, bottom: block.top })[0].map((value) => String(value ?? "").trim());
const described = (found: Located) => ({ sheet: { id: found.sheet.getSheetId(), name: found.sheet.getSheetName() }, range: a1(found.block), headers: headersOf(found.sheet, found.block) });

/** The headers and the records of a named range or a table, as they are now. */
export function readRange(workbook: Workbook, target: RangeTarget): RangeView | RangeMissing {
  const found = located(workbook, target);
  if ("state" in found) return found;
  const { block } = found;
  if ((block.bottom - block.top + 1) * (block.right - block.left + 1) > MOST_RANGE_CELLS) {
    throw new SheetError(`That range holds more than ${MOST_RANGE_CELLS} cells, which is more than is read at once. Bind to a smaller range.`);
  }
  return { state: "found", ...described(found), rows: block.bottom > block.top ? values(found.sheet, { ...block, top: block.top + 1 }) : [] };
}

/**
 * Adds one record after the last row of a named range or a table, which grows to hold it. `record` gives values by
 * header; `stamp` names headers that take the time of the server instead. Text is kept as text: what starts with `=`
 * is not a formula here, since a record comes from a form and must not compute over the rest of the workbook.
 *
 * A column the record leaves empty whose last record holds a formula takes that formula, moved down to the new row,
 * as a table's calculated column does (S3): the formula is the sheet's own, written by someone who edits it, never
 * what the record sent. The record answered holds what such a formula worked out.
 */
export async function appendRecord(api: FUniver, workbook: Workbook, target: RangeTarget, record: Record<string, unknown>, stamp: string[] = [], now: () => Date = () => new Date()): Promise<RangeAppended | RangeMissing> {
  const found = located(workbook, target);
  if ("state" in found) return found;
  const { sheet, block } = found;
  const headers = headersOf(sheet, block);
  const written: Record<string, Cell> = {};
  const at = now().toISOString();
  for (const header of new Set([...Object.keys(record), ...stamp])) {
    if (!header || !headers.includes(header)) {
      throw new SheetError(`The range has no column headed "${header}". Its headers are: ${headers.filter(Boolean).join(", ")}.`, { detail: { fields: ["record"], allowed: { record: headers.filter(Boolean) } } });
    }
    const value = stamp.includes(header) ? at : record[header] ?? null;
    if (value !== null && !["string", "number", "boolean"].includes(typeof value)) throw new SheetError("A cell holds text, a number, true or false, or null for empty.");
    if (typeof value === "number" && !Number.isFinite(value)) throw new SheetError(`"${header}" is not a number a cell can hold.`);
    written[header] = value as Cell;
  }
  const row = block.bottom + 1;
  if (row >= sheet.getMaxRows()) sheet.setRowCount(row + 1);
  // What stands right under the range is someone's: it moves down, and the record takes a row of its own.
  else if (values(sheet, { ...block, top: row, bottom: row })[0].some((value) => value !== null && value !== "")) sheet.insertRows(row, 1);
  // The formulas of the last record, where there is one, by column: what a column computes goes on in the new row.
  const last = block.bottom > block.top ? sheet.getRange(block.bottom, block.left, 1, headers.length).getFormulas()[0] ?? [] : [];
  const computed: number[] = [];
  const cells = headers.map((header, index) => {
    // A header that appears twice is its first column.
    const value = headers.indexOf(header) === index ? written[header] ?? null : null;
    if (value === null) {
      const formula = last[index];
      if (!formula) return null;
      computed.push(index);
      // The record is one row under the last; with a row inserted for it, the last record has not moved either.
      return { f: api.getFormula().moveFormulaRefOffset(formula, 0, row - block.bottom) };
    }
    if (typeof value === "boolean") return { v: value ? 1 : 0, t: CellValueType.BOOLEAN };
    return { v: value, t: typeof value === "number" ? CellValueType.NUMBER : CellValueType.STRING };
  });
  // The Facade empties a cell that is given null, though its types leave null out.
  sheet.getRange(row, block.left, 1, cells.length).setValues([cells] as unknown as CellValue[][]);
  const grown = { ...block, bottom: row };
  if (target.table !== undefined) {
    if (!await sheet.setTableRange(target.table, { startRow: grown.top, endRow: grown.bottom, startColumn: grown.left, endColumn: grown.right })) {
      throw new SheetError("The table could not be made to hold the new row.");
    }
  } else {
    const name = workbook.getDefinedName(found.name!.name);
    if (!name) return { state: "missing", missing: "name" };
    name.setRef(reference(sheet.getSheetName(), grown));
  }
  await api.getFormula().onCalculationResultApplied(20_000);
  const worked = computed.length ? values(sheet, { ...grown, top: row })[0] : [];
  const answered = Object.fromEntries(headers.filter(Boolean).map((header) => {
    const index = headers.indexOf(header);
    return [header, computed.includes(index) ? worked[index] ?? null : written[header] ?? null];
  }));
  return { state: "appended", sheet: { id: sheet.getSheetId(), name: sheet.getSheetName() }, range: a1(grown), headers, row: row + 1, record: answered };
}

/**
 * Works out a record without keeping it (S3: trying values without saving): it is added to the workbook open here as
 * `appendRecord` would add it, the formulas are worked out, and the range is read as it would then be. Whoever calls
 * this opens the workbook to read it and lets go of it unsaved, so nothing reaches the document or anyone else.
 */
export async function tryRecord(api: FUniver, workbook: Workbook, target: RangeTarget, record: Record<string, unknown>, stamp: string[] = [], now: () => Date = () => new Date()): Promise<RangeTried | RangeMissing> {
  const added = await appendRecord(api, workbook, target, record, stamp, now);
  if (added.state === "missing") return added;
  const read = readRange(workbook, target);
  if (read.state === "missing") return read;
  return { ...read, state: "tried", row: added.row, record: added.record };
}

const NAME = /^[A-Za-z_][A-Za-z0-9_.]{0,254}$/;
const looksLikeCell = (name: string) => /^[A-Za-z]{1,3}[0-9]+$/.test(name) || /^[Rr][0-9]*[Cc][0-9]*$/.test(name);

/**
 * Keeps a block picked by its addresses, such as A5:C20, as a named range of the workbook, and answers its id. A name
 * is made when none is given. Naming is a change of the workbook, made as the caller's.
 */
export function nameRange(workbook: Workbook, pick: { sheet?: string; range: string; name?: string }) {
  const sheet = pick.sheet === undefined ? workbook.getSheets()[0] : workbook.getSheetByName(pick.sheet);
  if (!sheet) throw new SheetError(`There is no sheet named "${pick.sheet}". The sheets are: ${workbook.getSheets().map((entry) => entry.getSheetName()).join(", ")}.`);
  const parsed = parsedReference(`x!${pick.range.trim().toUpperCase()}`);
  if (!parsed) throw new SheetError(`"${pick.range}" is not a block of cells. Name one like A5:C20.`);
  if (parsed.block.bottom >= sheet.getMaxRows() || parsed.block.right >= sheet.getMaxColumns()) throw new SheetError(`${pick.range} reaches past the end of the sheet.`);
  const taken = new Set(definedNames(workbook).map((entry) => entry.name.toLowerCase()));
  let name = pick.name?.trim();
  if (name !== undefined) {
    if (!NAME.test(name) || looksLikeCell(name)) throw new SheetError("A range's name starts with a letter or an underscore, holds letters, digits, underscores and full stops, and is not a cell's address.");
    if (taken.has(name.toLowerCase())) throw new SheetError(`The workbook has a range named "${name}" already. Choose another name, or bind to that one.`);
  } else {
    for (let number = 1; ; number++) {
      name = `Bound_range_${number}`;
      if (!taken.has(name.toLowerCase())) break;
    }
  }
  workbook.insertDefinedName(name, reference(sheet.getSheetName(), parsed.block));
  const made = definedNames(workbook).find((entry) => entry.name === name);
  if (!made) throw new SheetError("The range could not be named.");
  return { sheet: { id: sheet.getSheetId(), name: sheet.getSheetName() }, name: { id: made.id, name: made.name }, range: a1(parsed.block) };
}

/** Takes a named range away, by its id. Its cells stay as they are; whatever was bound to the name has to be bound again. */
export function removeName(workbook: Workbook, id: string) {
  const name = definedNames(workbook).find((entry) => entry.id === id);
  if (!name) throw new SheetError("The workbook has no named range with that id. office.range.list gives the ones it has.");
  if (!workbook.deleteDefinedName(name.name)) throw new SheetError(`The range "${name.name}" could not be removed.`);
  return { removed: { id: name.id, name: name.name } };
}
