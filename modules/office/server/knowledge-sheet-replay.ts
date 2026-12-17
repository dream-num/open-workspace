import { ObjectMatrix, Styles, type ICellData, type IRange, type IWorkbookData, type Nullable } from "@univerjs/core";
import { deserializeRangeWithSheet } from "@univerjs/engine-formula";
import { prepareSetRangeValuesMutation, SetRangeValuesMutation, type ISetRangeValuesMutationParams } from "@univerjs/sheets";
import { parseProtocolChangeset, transformSnapshotToWorkbookData } from "@univerjs-pro/collaboration";
import type { IDatabaseAdapter, UnitLoadDataWithBlocks } from "@univerjs-pro/collaboration-service";
import { UniverType } from "@univerjs/protocol";
import { fileRef } from "@open-workspace/core/files";
import type { PassageSources } from "@open-workspace/server-core/knowledge";
import { threadMutation } from "./knowledge-sheet-blocks.ts";
import { formulaCell } from "./knowledge-sheet.ts";

/** Only the saved snapshot supplies computed results. A value edit can invalidate even a formula on another sheet. */
export function discardResults(book: IWorkbookData) {
  for (const sheet of Object.values(book.sheets)) {
    const rows = Object.entries(sheet?.cellData ?? {}) as Array<[string, Record<number, ICellData>]>;
    const ranges: IRange[] = [];
    for (const [, row] of rows) for (const cell of Object.values(row)) {
      if (!cell || !formulaCell(cell)) continue;
      delete cell.v;
      delete cell.p;
      if (cell.ref) ranges.push(deserializeRangeWithSheet(cell.ref).range);
    }
    // Spill followers carry no formula marker. Sweep populated rows once, even for whole-column references.
    if (!ranges.length) continue;
    ranges.sort((a, b) => a.startRow - b.startRow);
    let next = 0;
    let active: IRange[] = [];
    for (const [row, cells] of rows) {
      while (next < ranges.length && ranges[next].startRow <= +row) active.push(ranges[next++]);
      active = active.filter(range => range.endRow >= +row).sort((a, b) => a.startColumn - b.startColumn);
      if (!active.length) continue;
      let at = 0;
      for (const [column, cell] of Object.entries(cells)) {
        while (at < active.length && active[at].endColumn < +column) at++;
        if (cell && at < active.length && active[at].startColumn <= +column) {
          delete cell.v;
          delete cell.p;
        }
      }
    }
  }
}

/** Use the SDK's value staging semantics, without launching a formula runtime for each small edit.
 * Structural mutations still require the normal snapshot materializer. */
export async function replaySheetValues(loaded: UnitLoadDataWithBlocks, cellsOnly = false): Promise<IWorkbookData | undefined> {
  if (!loaded.changesets.length) return;
  const changes: ISetRangeValuesMutationParams[] = [];
  for (const record of loaded.changesets) for (const mutation of parseProtocolChangeset(record).mutations) {
    // Partial block reads consume only cells. Thread anchors are verified on the full committed unit.
    if (cellsOnly && threadMutation(mutation.id)) continue;
    if (mutation.id !== SetRangeValuesMutation.id) return;
    const params = mutation.params as ISetRangeValuesMutationParams;
    if (params.unitId !== loaded.snapshot.unitID || !params.cellValue) return;
    changes.push(params);
  }
  const book = await transformSnapshotToWorkbookData(loaded.snapshot, [...loaded.sheetBlocks]);
  const styles = new Styles(book.styles);
  discardResults(book);
  for (const change of changes) {
    const sheet = book.sheets[change.subUnitId];
    if (!sheet) return;
    const cells = new ObjectMatrix<Nullable<ICellData>>(sheet.cellData ??= {});
    const prepared = prepareSetRangeValuesMutation(cells, styles, change);
    for (const [id, style] of Object.entries(prepared.styles)) styles.addCustomStyle(id, style);
    for (const [row, values] of Object.entries(prepared.after)) for (const [column, cell] of Object.entries(values)) {
      if (cell == null) cells.realDeleteValue(+row, +column);
      else cells.setValue(+row, +column, cell);
    }
  }
  discardResults(book);
  return book;
}

/** The SDK saves automatic snapshots outside the submit transaction. A committed head may already
 * have been indexed without its calculated values. An indexing outage must not fail a native save. */
export function notifySheetSnapshots(adapter: IDatabaseAdapter, saved: NonNullable<PassageSources["snapshotSaved"]>, log: (error: unknown) => void): IDatabaseAdapter {
  const save: IDatabaseAdapter["saveSnapshot"] = async (context, input) => {
    await adapter.saveSnapshot(context, input);
    const { type, unitID, rev } = input.snapshot;
    if (type !== UniverType.UNIVER_SHEET) return;
    try {
      const unit = await adapter.getUnit(context, unitID);
      if (unit?.metadata.file === true && typeof unit.metadata.workspace === "string" && unit.headRevision === rev) {
        await saved(fileRef(unit.metadata.workspace, unitID), rev);
      }
    } catch (error) { log(error); }
  };
  return new Proxy(adapter, {
    get(target, property) {
      if (property === "saveSnapshot") return save;
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
