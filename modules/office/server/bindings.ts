import { CellValueType, CommandType, UniverInstanceType, type CellValue, type ICellData, type IMutationInfo, type Nullable } from "@univerjs/core";
import type { FUniver } from "@univerjs/core/facade";
import { WorkspaceError } from "@open-workspace/core/errors";
import { BINDING_PROVIDER, BindingBroken, BindingConflict, type BindableParts, type BoundCell, type BoundTarget, type BindingProvider } from "@open-workspace/server-core/bindings";
import { DOCUMENTS, type Caller, type Documents } from "@open-workspace/server-core/documents";
import type { ServerModule } from "@open-workspace/server-core/module";
import { COLLABORATION, type Collaboration } from "./collaboration.ts";
import { withUniver } from "./tools/headless.ts";
import { columnName, openWorkbook } from "./tools/sheets.ts";

/*
 * Spreadsheets as the first binding provider (docs/design/sites.md, section 5; decision 0005), on Univer's public Facade
 * in the headless Univer the document tools use. A binding is kept by the worksheet's id and a named range's or a
 * table's id: Univer moves a named range and a table with the rows and columns inserted and deleted around them and
 * keeps them through a worksheet's renaming (verified on 1.5.2), so a page bound to "Equipment" keeps showing the same
 * records. A range picked by its address becomes a named range of the workbook, made as the caller's change.
 *
 * Reads are the caller's, of the document's newest revision. An appended record is a row inserted below the target,
 * written and taken into the target, recorded as the mutations the Facade ran and submitted through collaboration as
 * the caller's own changeset, so everyone with the workbook open sees it arrive and its history names the caller.
 */

type Workbook = ReturnType<FUniver["createWorkbook"]>;
type Worksheet = ReturnType<Workbook["getActiveSheet"]>;
interface Block { top: number; left: number; bottom: number; right: number }
interface TableInfo { name: string; subUnitId: string; range: { startRow: number; startColumn: number; endRow: number; endColumn: number } }
/** The Facade the sheets-table plugin adds to a workbook. */
interface TableFacade { getTableInfo(id: string): TableInfo | undefined; getTableList(): ({ id: string } & TableInfo)[]; addTable?: unknown }
interface TableSheetFacade { setTableRange(tableId: string, range: TableInfo["range"]): Promise<boolean> | boolean }

const cellName = (row: number, column: number) => `${columnName(column)}${row + 1}`;
const rangeText = (block: Block) => `${cellName(block.top, block.left)}:${cellName(block.bottom, block.right)}`;
const quoted = (name: string) => /^[A-Za-z_][A-Za-z0-9_.]*$/.test(name) ? name : `'${name.replace(/'/g, "''")}'`;

/** Reads `Sheet1!$A$3:$C$6` or `'My sheet'!A3:C6` as a worksheet's name and a block. */
export function parseReference(text: string): { sheet: string; block: Block } | undefined {
  const match = /^(?:'((?:[^']|'')+)'|([^!']+))!\$?([A-Z]{1,3})\$?(\d+)(?::\$?([A-Z]{1,3})\$?(\d+))?$/.exec(text.trim());
  if (!match) return undefined;
  const column = (letters: string) => [...letters].reduce((sum, letter) => sum * 26 + letter.charCodeAt(0) - 64, 0) - 1;
  const top = Number(match[4]) - 1;
  const left = column(match[3]);
  return {
    sheet: match[1]?.replace(/''/g, "'") ?? match[2],
    block: { top, left, bottom: match[6] ? Number(match[6]) - 1 : top, right: match[5] ? column(match[5]) : left },
  };
}

/** Reads `A5:C20` or `B2` as a block. */
function blockOf(range: string): Block {
  const parsed = parseReference(`x!${range}`);
  if (!parsed) throw new WorkspaceError("invalid_input", `"${range}" is not a range of cells. Name one like A5:C20.`);
  const { block } = parsed;
  return { top: Math.min(block.top, block.bottom), left: Math.min(block.left, block.right), bottom: Math.max(block.top, block.bottom), right: Math.max(block.left, block.right) };
}

const cellValue = (cell: Nullable<ICellData>): BoundCell => {
  const value = cell?.v ?? null;
  if (cell?.t === CellValueType.BOOLEAN) return Boolean(Number(value));
  return value === null || ["string", "number", "boolean"].includes(typeof value) ? value as BoundCell : String(value);
};

/** Where a binding's target is now, in the workbook as it was read; `BindingBroken` when it is gone. */
function locate(workbook: Workbook, bound: BoundTarget): { sheet: Worksheet; block: Block; targetName: string; table?: string } {
  const sheet = workbook.getSheets().find((entry) => entry.getSheetId() === bound.sheet);
  if (!sheet) throw new BindingBroken("Its worksheet was deleted.");
  if ("name" in bound.target) {
    const { name: id } = bound.target;
    const defined = workbook.getDefinedNames().find((entry) => entry.toBuilder().build().id === id);
    if (!defined) throw new BindingBroken("Its named range was deleted.");
    const reference = parseReference(defined.getFormulaOrRefString());
    if (!reference) throw new BindingBroken(`Its named range ${defined.getName()} is not a range of cells any more.`);
    const owner = workbook.getSheetByName(reference.sheet);
    if (!owner || owner.getSheetId() !== bound.sheet) throw new BindingBroken(`Its named range ${defined.getName()} points at another worksheet now.`);
    return { sheet, block: reference.block, targetName: defined.getName() };
  }
  const info = (workbook as unknown as TableFacade).getTableInfo(bound.target.table);
  if (!info) throw new BindingBroken("Its table was deleted.");
  if (info.subUnitId !== bound.sheet) throw new BindingBroken(`Its table ${info.name} is on another worksheet now.`);
  const { startRow, startColumn, endRow, endColumn } = info.range;
  return { sheet, block: { top: startRow, left: startColumn, bottom: endRow, right: endColumn }, targetName: info.name, table: bound.target.table };
}

function headersOf(sheet: Worksheet, block: Block) {
  return sheet.getRange(block.top, block.left, 1, block.right - block.left + 1).getCellDatas()[0].map((cell) => String(cellValue(cell) ?? "").trim());
}

/** Two cells hold the same when they read the same: a number kept as text is the number. */
const same = (left: BoundCell, right: BoundCell) => left === right || (left !== null && right !== null && String(left) === String(right)) || ((left ?? "") === "" && (right ?? "") === "");

/** The record a row of the target holds, by header. */
function recordAt(sheet: Worksheet, block: Block, headers: string[], row: number): Record<string, BoundCell> {
  const cells = sheet.getRange(block.top + row, block.left, 1, headers.length).getCellDatas()[0];
  return Object.fromEntries(headers.map((header, at) => [header, cellValue(cells[at])]));
}

/** Writes values into a record's cells by header; a header the target lacks is refused. */
function writeRecord(sheet: Worksheet, block: Block, headers: string[], row: number, values: Record<string, BoundCell>) {
  if (row < 1 || block.top + row > block.bottom) throw new WorkspaceError("invalid_input", `The bound range has no record ${row}.`);
  for (const [header, value] of Object.entries(values)) {
    const at = headers.indexOf(header);
    if (at < 0) throw new WorkspaceError("invalid_input", `The bound range has no column ${header}.`);
    sheet.getRange(block.top + row, block.left + at, 1, 1).setValue(value as CellValue);
  }
}

/** Runs `work` and gives back the mutations it ran that a document keeps: the ones collaboration carries. */
async function recorded<T>(api: FUniver, unit: string, work: () => T | Promise<T>) {
  const mutations: IMutationInfo[] = [];
  const listening = api.addEvent(api.Event.CommandExecuted, (event) => {
    if (event.type === CommandType.MUTATION && !event.options?.onlyLocal && !event.options?.fromCollab) mutations.push({ id: event.id, params: event.params });
  });
  try {
    const result = await work();
    return { result, mutations: mutations.filter((mutation) => (mutation.params as { unitId?: string } | undefined)?.unitId === unit) };
  } finally { listening.dispose(); }
}

export function sheetBindings(documents: Documents, collaboration: Collaboration | undefined, license: string): BindingProvider {
  async function sheetFile(caller: Caller, source: string) {
    const file = await documents.find(caller, source);
    if (!file) throw new WorkspaceError("not_found", "There is no such spreadsheet, or it has not been shared with you.");
    if (file.kind !== "sheet") throw new WorkspaceError("invalid_input", `${file.name} is not a spreadsheet.`);
    return file;
  }
  /** Opens the workbook's newest revision as the caller, and saves what `work` changed as the caller's own change. */
  async function inWorkbook<T>(caller: Caller, source: string, changes: boolean, work: (api: FUniver, workbook: Workbook) => T | Promise<T>): Promise<T & { revision: number }> {
    const file = await sheetFile(caller, source);
    if (changes && !await documents.allowed(caller, source, "edit")) throw new WorkspaceError("forbidden", `Changing ${file.name} needs an editor's access to it.`);
    return withUniver(license, { id: file.id, type: UniverInstanceType.UNIVER_SHEET }, async (api) => {
      const { snapshot, revision } = await (collaboration ?? documents).read(caller, file.id);
      const workbook = openWorkbook(api, file.id, file.name, snapshot);
      if (!changes) return { ...await work(api, workbook), revision };
      const { result, mutations } = await recorded(api, file.id, () => work(api, workbook));
      if (collaboration) return { ...result, revision: await collaboration.submit(caller, file.id, mutations, revision) };
      const saved = await documents.save(caller, file.id, { snapshot: workbook.save(), preview: file.preview ?? "" }, revision);
      return { ...result, revision: saved.savedAt ?? revision };
    });
  }

  return {
    kinds: ["sheet"],
    async describe(caller, source) {
      const { revision: _revision, ...parts } = await inWorkbook(caller, source, false, (_api, workbook): BindableParts => {
        const sheets = workbook.getSheets().map((sheet) => ({ id: sheet.getSheetId(), name: sheet.getSheetName() }));
        const names = workbook.getDefinedNames().flatMap((defined) => {
          const reference = parseReference(defined.getFormulaOrRefString());
          const sheet = reference && workbook.getSheetByName(reference.sheet);
          return reference && sheet ? [{ id: defined.toBuilder().build().id!, name: defined.getName(), sheet: sheet.getSheetId(), range: rangeText(reference.block) }] : [];
        });
        const tables = ((workbook as unknown as TableFacade).getTableList?.() ?? []).map((table) => ({
          id: table.id, name: table.name, sheet: table.subUnitId,
          range: rangeText({ top: table.range.startRow, left: table.range.startColumn, bottom: table.range.endRow, right: table.range.endColumn }),
        }));
        return { sheets, names, tables };
      });
      return parts;
    },
    async pin(caller, source, sheetGiven, range, label) {
      // A range may be its header row alone, for a form whose records are all still to come.
      const block = blockOf(range);
      return inWorkbook(caller, source, true, (_api, workbook) => {
        const sheet = workbook.getSheets().find((entry) => entry.getSheetId() === sheetGiven) ?? workbook.getSheetByName(sheetGiven);
        if (!sheet) throw new WorkspaceError("invalid_input", `The workbook has no worksheet ${sheetGiven}.`);
        const taken = new Set(workbook.getDefinedNames().map((entry) => entry.getName().toLowerCase()));
        const stem = (label ?? "Site data").replace(/[^A-Za-z0-9_]+/g, "_").replace(/^([^A-Za-z_])/, "_$1").slice(0, 60) || "Site_data";
        let name = stem;
        for (let count = 2; taken.has(name.toLowerCase()); count++) name = `${stem}_${count}`;
        workbook.insertDefinedName(name, `${quoted(sheet.getSheetName())}!$${columnName(block.left)}$${block.top + 1}:$${columnName(block.right)}$${block.bottom + 1}`);
        const made = workbook.getDefinedName(name);
        if (!made) throw new WorkspaceError("internal", "The named range could not be made.");
        return { source, sheet: sheet.getSheetId(), target: { name: made.toBuilder().build().id! }, targetName: name, range: rangeText(block), headers: headersOf(sheet, block) };
      });
    },
    async read(caller, bound) {
      return inWorkbook(caller, bound.source, false, (_api, workbook) => {
        const { sheet, block, targetName } = locate(workbook, bound);
        const headers = headersOf(sheet, block);
        const rows = block.bottom > block.top
          ? sheet.getRange(block.top + 1, block.left, block.bottom - block.top, block.right - block.left + 1).getCellDatas().map((line) => line.map(cellValue))
          : [];
        return { headers, rows, sheetName: sheet.getSheetName(), targetName, range: rangeText(block) };
      });
    },
    async append(caller, bound, values) {
      const done = await inWorkbook(caller, bound.source, true, async (api, workbook) => {
        const { sheet, block, table } = locate(workbook, bound);
        const headers = headersOf(sheet, block);
        const unknown = Object.keys(values).filter((header) => !headers.includes(header));
        if (unknown.length) throw new WorkspaceError("invalid_input", `The bound range has no column ${unknown.join(", ")}.`);
        const row = block.bottom + 1;
        // A row of its own below the target, so that nothing under it is written over; then the target takes it in.
        sheet.insertRows(row, 1);
        sheet.getRange(row, block.left, 1, headers.length).setValues([headers.map((header) => (values[header] ?? null) as CellValue)]);
        const grown = { ...block, bottom: row };
        if (table) await (sheet as unknown as TableSheetFacade).setTableRange(table, { startRow: grown.top, startColumn: grown.left, endRow: grown.bottom, endColumn: grown.right });
        else workbook.getDefinedNames().find((entry) => entry.toBuilder().build().id === (bound.target as { name: string }).name)!
          .setRef(`${quoted(sheet.getSheetName())}!$${columnName(grown.left)}$${grown.top + 1}:$${columnName(grown.right)}$${grown.bottom + 1}`);
        await api.getFormula().onCalculationResultApplied(20_000).catch(() => undefined);
        return { row: row + 1 };
      });
      return { row: done.row, revision: done.revision };
    },
    async update(caller, bound, row, expected, values) {
      const done = await inWorkbook(caller, bound.source, true, async (api, workbook) => {
        const { sheet, block } = locate(workbook, bound);
        const headers = headersOf(sheet, block);
        if (row < 1 || block.top + row > block.bottom) throw new WorkspaceError("invalid_input", `The bound range has no record ${row}.`);
        const before = recordAt(sheet, block, headers, row);
        const changed = Object.entries(expected).filter(([header, value]) => !same(before[header] ?? null, value));
        if (changed.length) throw new BindingConflict(`Someone changed ${changed.map(([header]) => header).join(", ")} of this record since you saw it.`, before);
        writeRecord(sheet, block, headers, row, values);
        await api.getFormula().onCalculationResultApplied(20_000).catch(() => undefined);
        return { record: recordAt(sheet, block, headers, row) };
      });
      return { record: done.record, revision: done.revision };
    },
    async trial(caller, bound, changes) {
      // Opened, changed and read in a Univer of its own, which is let go of afterwards: nothing is submitted or saved.
      return inWorkbook(caller, bound.source, false, async (api, workbook) => {
        const { sheet, block, targetName } = locate(workbook, bound);
        const headers = headersOf(sheet, block);
        for (const change of changes) writeRecord(sheet, block, headers, change.row, change.values);
        await api.getFormula().onCalculationResultApplied(20_000).catch(() => undefined);
        const rows = block.bottom > block.top
          ? sheet.getRange(block.top + 1, block.left, block.bottom - block.top, block.right - block.left + 1).getCellDatas().map((line) => line.map(cellValue))
          : [];
        return { headers, rows, sheetName: sheet.getSheetName(), targetName, range: rangeText(block) };
      });
    },
  };
}

/** The provider as a module of its own: Sites, or any module that binds pages to data, finds it by its token. */
export const bindings: ServerModule = {
  manifest: { id: "bindings", version: "0.1.0", platform: 1, requires: [DOCUMENTS], optional: [COLLABORATION], provides: [BINDING_PROVIDER] },
  start({ config }, services) {
    services.provide(BINDING_PROVIDER, sheetBindings(services.get(DOCUMENTS), services.find(COLLABORATION), config.browserLicense));
    return {};
  },
};
