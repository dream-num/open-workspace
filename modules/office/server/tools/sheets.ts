import { CellValueType, CustomRangeType, type ICellData, type IDocumentBody } from "@univerjs/core";
import { OFFICE_MENTION_FIELD, officeMentionPerson } from "@open-workspace/core/office-mention";
import type { FUniver } from "@univerjs/core/facade";
import { ToolInputError } from "./define.ts";
import { withCurrentNames } from "../mentions.ts";

/*
 * What a program does with a spreadsheet, through the Facade: read a block of cells, write one, and change
 * the sheet's shape. Cells are named the way people name them, "B2" and "A1:C10", and rows of values are
 * arrays of arrays, top to bottom.
 */

export type Workbook = ReturnType<FUniver["createWorkbook"]>;
type Worksheet = ReturnType<Workbook["getActiveSheet"]>;
/** What a cell holds for a program. A string that starts with "=" is a formula. `null` is an empty cell. */
export type Cell = string | number | boolean | null;

/** A read returns at most this many cells; a larger block is cut off at whole rows and says so. */
const MOST_CELLS = 20_000;
/** The widest and longest a sheet may be made to grow, the limits of the Excel format. */
export const MOST_ROWS = 1_048_576;
const MOST_COLUMNS = 16_384;

export class SheetError extends ToolInputError {}

export const columnName = (index: number): string => index < 26
  ? String.fromCharCode(65 + index) : columnName(Math.floor(index / 26) - 1) + String.fromCharCode(65 + index % 26);
const cellName = (row: number, column: number) => `${columnName(column)}${row + 1}`;

/** Reads "B2" as a row and a column, counted from 0. */
export function position(cell: string) {
  const match = /^\$?([A-Za-z]{1,3})\$?([1-9]\d{0,6})$/.exec(cell.trim());
  if (!match) throw new SheetError(`"${cell}" is not a cell. Name one like B2.`);
  const column = [...match[1].toUpperCase()].reduce((sum, letter) => sum * 26 + letter.charCodeAt(0) - 64, 0) - 1;
  const row = Number(match[2]) - 1;
  if (row >= MOST_ROWS || column >= MOST_COLUMNS) throw new SheetError(`${cell} is outside what a sheet can hold.`);
  return { row, column };
}

/** Reads "A1:C10" or "B2" as a block inside the sheet. */
function block(sheet: Worksheet, range: string) {
  const [from, to = from] = range.split(":");
  const start = position(from);
  const end = position(to);
  const top = Math.min(start.row, end.row);
  const left = Math.min(start.column, end.column);
  // A range may reach past the sheet's edge; what is read ends at the edge.
  const bottom = Math.min(Math.max(start.row, end.row), sheet.getMaxRows() - 1);
  const right = Math.min(Math.max(start.column, end.column), sheet.getMaxColumns() - 1);
  if (top > bottom || left > right) throw new SheetError(`${range} is outside the sheet, which ends at ${cellName(sheet.getMaxRows() - 1, sheet.getMaxColumns() - 1)}.`);
  return { top, left, rows: bottom - top + 1, columns: right - left + 1 };
}

export function openWorkbook(api: FUniver, id: string, name: string, snapshot: unknown): Workbook {
  // The file's id and name are the catalog's, whatever a snapshot that was copied or imported says.
  return api.createWorkbook({ ...(snapshot as object | undefined), id, name });
}

function sheetNamed(workbook: Workbook, name: string | undefined, includeSheets = true): Worksheet {
  if (name === undefined) return workbook.getSheets()[0] ?? workbook.getActiveSheet();
  const sheet = workbook.getSheetByName(name);
  if (!sheet) {
    if (!includeSheets) throw new SheetError("The selected worksheet is no longer available.");
    const names = workbook.getSheets().map((entry) => entry.getSheetName());
    throw new SheetError(`There is no sheet named "${name}". The sheets are: ${names.join(", ")}.`, {
      detail: { fields: ["sheet"], allowed: { sheet: names } },
      hintCapabilities: ["office.sheet.read"], hint: "Read the workbook with `office.sheet.read` and the file's id alone first: it lists the sheets there are. Then use one of those names.",
    });
  }
  return sheet;
}

/** How far a sheet's content reaches. A sheet with nothing in it reports its first cell as its last one. */
function extent(sheet: Worksheet) {
  const rows = sheet.getLastRow() + 1;
  const columns = sheet.getLastColumn() + 1;
  if (rows > 1 || columns > 1) return { rows, columns };
  const first = sheet.getRange(0, 0, 1, 1);
  return first.getValue() === null && !first.getFormula() ? { rows: 0, columns: 0 } : { rows: 1, columns: 1 };
}
const listed = (workbook: Workbook) => workbook.getSheets().map((sheet) => ({ name: sheet.getSheetName(), ...extent(sheet) }));

export interface SheetView {
  /** Every sheet of the workbook, with how far its content reaches. */
  sheets: { name: string; rows: number; columns: number }[];
  sheet: string;
  /** The block the values are of, or `null` for a sheet with nothing in it. */
  range: string | null;
  values: Cell[][];
  /** The formulas among the cells, by cell. Their values are in `values`. */
  formulas?: Record<string, string>;
  /** The people mentioned in a cell's text, by cell (MN2): each by id, with the name the cell shows. */
  mentions?: Record<string, { id: string; name: string }[]>;
  note?: string;
}

/** A rich text's words, as the cell shows them: without its marks and its last paragraph's end. */
const richText = (dataStream: string) => dataStream.replace(/\r\n$/, "").replace(/\r/g, "\n").replace(/[\u0000-\u0009\u000b-\u001f]/g, "");

/** The people a cell's rich text mentions (MN2), in the order it names them, with the name it shows. */
function cellMentions(body: IDocumentBody) {
  return [...body.customRanges ?? []].sort((left, right) => left.startIndex - right.startIndex).flatMap((range) => {
    const properties = range.properties as { fieldType?: unknown; instruction?: unknown } | undefined;
    const id = range.rangeType === CustomRangeType.FIELD && properties?.fieldType === OFFICE_MENTION_FIELD ? officeMentionPerson(properties.instruction) : undefined;
    return id ? [{ id, name: body.dataStream.slice(range.startIndex, range.endIndex + 1).replace(/[\u0000-\u001f]/g, "").replace(/^@/, "") }] : [];
  });
}

/** The values of a block: the one asked for, or everything the sheet holds. */
export function readSheet(workbook: Workbook, sheetName?: string, range?: string, { includeSheets = true, sheetId, names }: { includeSheets?: boolean; sheetId?: string; names?: ReadonlyMap<string, string> } = {}): SheetView {
  const sheet = sheetId === undefined ? sheetNamed(workbook, sheetName, includeSheets) : workbook.getSheetBySheetId(sheetId);
  if (!sheet || (sheetId !== undefined && sheetName !== undefined && sheet.getSheetName() !== sheetName)) {
    throw new SheetError("The selected worksheet changed or is no longer available.");
  }
  const view: SheetView = { sheets: includeSheets ? listed(workbook) : [], sheet: sheet.getSheetName(), range: null, values: [] };
  const holds = extent(sheet);
  if (!range && !holds.rows) return view;
  const asked = range ? block(sheet, range) : { top: 0, left: 0, ...holds };
  const rows = Math.max(1, Math.min(asked.rows, Math.floor(MOST_CELLS / asked.columns)));
  const cells = sheet.getRange(asked.top, asked.left, rows, asked.columns);
  view.range = `${cellName(asked.top, asked.left)}:${cellName(asked.top + rows - 1, asked.left + asked.columns - 1)}`;
  // A cell that holds true or false stores it as 1 or 0 and says so in its type. A cell of rich text, such as one
  // with a mention, keeps its text in its document and has no value of its own: its text is its value.
  const mentions: Record<string, { id: string; name: string }[]> = {};
  view.values = cells.getCellDatas().map((line, row) => line.map((cell, column): Cell => {
    if (cell?.v == null && cell?.p?.body && !cell.f && !cell.si) {
      const found = cellMentions(cell.p.body).map((mention) => ({ id: mention.id, name: names?.get(mention.id) ?? mention.name }));
      if (found.length) mentions[cellName(asked.top + row, asked.left + column)] = found;
      // Each mention's own field shows the name the directory has now; text typed by hand stays as typed (PAT-06).
      return richText((names?.size ? withCurrentNames(cell.p.body, names) : cell.p.body)?.dataStream ?? "");
    }
    const value = cell?.v ?? null;
    return cell?.t === CellValueType.BOOLEAN ? Boolean(Number(value)) : value;
  }));
  if (Object.keys(mentions).length) view.mentions = mentions;
  const formulas: Record<string, string> = {};
  cells.getFormulas().forEach((line, row) => line.forEach((formula, column) => {
    if (formula) formulas[cellName(asked.top + row, asked.left + column)] = formula;
  }));
  if (Object.keys(formulas).length) view.formulas = formulas;
  if (rows < asked.rows) view.note = `Only the first ${rows} of ${asked.rows} rows are here. Ask for a range to read the rest.`;
  return view;
}

// A string supplied by a program is text, even when the editor could parse it as a number or date.
function literalCell(value: Cell): ICellData | null {
  if (value === null) return null;
  if (typeof value === "boolean") return { v: Number(value), t: CellValueType.BOOLEAN };
  return { v: value, t: typeof value === "number" ? CellValueType.NUMBER : CellValueType.STRING };
}

/** Checks what a program sent as rows, and makes every row as long as the longest. */
function table(rows: unknown): (ICellData | null)[][] {
  if (!Array.isArray(rows) || !rows.length || rows.some((row) => !Array.isArray(row))) throw new SheetError("rows must be a list of rows, each a list of cell values.");
  const width = Math.max(...(rows as unknown[][]).map((row) => row.length));
  if (!width) throw new SheetError("rows has no cells in it.");
  return (rows as unknown[][]).map((row) => Array.from({ length: width }, (_, column) => {
    const value = row[column] ?? null;
    if (value !== null && !["string", "number", "boolean"].includes(typeof value)) throw new SheetError("A cell holds text, a number, true or false, or null for empty.");
    return typeof value === "string" && value.startsWith("=") ? { f: value } : literalCell(value as Cell);
  }));
}

/**
 * Puts rows of values into a sheet, with their top left corner at `cell`, and waits for the formulas they
 * touch. A sheet that is named and does not exist is added, and a sheet too small for the rows grows.
 */
export async function writeRows(api: FUniver, workbook: Workbook, sheetName: string | undefined, cell: string, rows: unknown): Promise<SheetView> {
  const values = table(rows);
  const start = position(cell);
  if (start.row + values.length > MOST_ROWS || start.column + values[0].length > MOST_COLUMNS) throw new SheetError("The rows reach past what a sheet can hold.");
  const sheet = sheetName !== undefined && !workbook.getSheetByName(sheetName) ? workbook.insertSheet(sheetName) : sheetNamed(workbook, sheetName);
  if (start.row + values.length > sheet.getMaxRows()) sheet.setRowCount(start.row + values.length);
  if (start.column + values[0].length > sheet.getMaxColumns()) sheet.setColumnCount(start.column + values[0].length);
  // The Facade empties a cell that is given null, though its types leave null out.
  sheet.getRange(start.row, start.column, values.length, values[0].length).setValues(values as ICellData[][]);
  await api.getFormula().onCalculationResultApplied(20_000);
  return readSheet(workbook, sheet.getSheetName(), `${cellName(start.row, start.column)}:${cellName(start.row + values.length - 1, start.column + values[0].length - 1)}`);
}

export function readInputCell(workbook: Workbook, sheetId: string, address: string) {
  const view = readSheet(workbook, undefined, address, { sheetId, includeSheets: false });
  const { row, column } = position(address);
  const cell = workbook.getSheetBySheetId(sheetId)!.getRange(row, column, 1, 1).getCellData();
  return { value: view.values[0][0], input: !cell?.f && !cell?.si && !cell?.p && !view.formulas?.[address] };
}

/** Save literal input by worksheet id. The comparison and the edit run on the same workbook revision. */
export async function setInputCell(api: FUniver, workbook: Workbook, sheetId: string, address: string, expected: Cell, value: Cell) {
  const before = readInputCell(workbook, sheetId, address);
  if (before.value !== expected) throw new SheetError("The cell changed since it was read. Read it again before saving.");
  const { row, column } = position(address);
  const cell = workbook.getSheetBySheetId(sheetId)!.getRange(row, column, 1, 1);
  if (!before.input) throw new SheetError("Formula and rich-text cells cannot be replaced by a scalar input.");
  cell.setValues([[literalCell(value)]] as ICellData[][]);
  await api.getFormula().onCalculationResultApplied(20_000);
  return { value: readSheet(workbook, undefined, address, { sheetId, includeSheets: false }).values[0][0] };
}

export const changes = ["insert_rows", "delete_rows", "insert_columns", "delete_columns", "add_sheet", "rename_sheet", "delete_sheet"] as const;
export type Change = (typeof changes)[number];

/**
 * Changes the shape of a sheet or of the workbook. `at` is where rows or columns go in or come out, as people
 * count them: a row number from 1, or a column letter.
 */
export async function reshape(api: FUniver, workbook: Workbook, sheetName: string | undefined, change: Change, { at, count = 1, name }: { at?: string | number; count?: number; name?: string }) {
  if (!Number.isInteger(count) || count < 1 || count > 10_000) throw new SheetError("count must be a whole number from 1 to 10000.");
  const title = () => {
    const wanted = name?.trim();
    if (!wanted) throw new SheetError("Give the sheet's name in `name`.");
    if (workbook.getSheetByName(wanted)) throw new SheetError(`There is a sheet named "${wanted}" already.`);
    return wanted;
  };
  if (change === "add_sheet") {
    workbook.insertSheet(title());
  } else {
    const sheet = sheetNamed(workbook, sheetName);
    if (change === "rename_sheet") {
      sheet.setName(title());
    } else if (change === "delete_sheet") {
      if (workbook.getSheets().length < 2) throw new SheetError("A workbook keeps at least one sheet.");
      workbook.deleteSheet(sheet);
    } else {
      const ofRows = change.endsWith("rows");
      if (at === undefined) throw new SheetError(`Say where in \`at\`: ${ofRows ? "a row number, such as 3" : "a column letter, such as C"}.`);
      const index = ofRows ? position(`A${at}`).row : position(`${at}1`).column;
      const size = ofRows ? sheet.getMaxRows() : sheet.getMaxColumns();
      if (change.startsWith("insert")) {
        if (index > size) throw new SheetError(`${at} is past the end of the sheet.`);
        if (ofRows) sheet.insertRows(index, count); else sheet.insertColumns(index, count);
      } else {
        if (index + count > size) throw new SheetError(`The sheet has no ${ofRows ? "rows" : "columns"} that far out.`);
        if (count >= size) throw new SheetError(`A sheet keeps at least one ${ofRows ? "row" : "column"}.`);
        if (ofRows) sheet.deleteRows(index, count); else sheet.deleteColumns(index, count);
      }
    }
  }
  await api.getFormula().onCalculationResultApplied(20_000);
  return { sheets: listed(workbook) };
}

/** The few lines a file list shows of a workbook: the start of its first sheet, as the editor gives them. */
export function previewOf(workbook: Workbook) {
  const sheet = workbook.getSheets()[0];
  if (!sheet) return "";
  return sheet.getRange(0, 0, Math.min(6, sheet.getMaxRows()), Math.min(5, sheet.getMaxColumns())).getDisplayValues()
    .map((row) => row.map((value) => value.replace(/[\r\n\t]/g, " ").slice(0, 60)).join("\t")).join("\n");
}
