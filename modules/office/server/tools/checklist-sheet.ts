import { CellValueType, type ICellData } from "@univerjs/core";
import type { FUniver } from "@univerjs/core/facade";
import { checklistHeaders } from "./checklist-rows.ts";
import { listRanges, nameRange } from "./ranges.ts";
import type { Workbook } from "./sheets.ts";

const marker = "openWorkspaceFirstDayChecklist";
const width = checklistHeaders.length;

/** Only creation enrolls a workbook, worksheet and native range. Renaming any of them preserves their ids. */
export async function initializeChecklist(api: FUniver, workbook: Workbook, rows: string[][]) {
  const { sheet, name } = nameRange(workbook, { name: "SetupChecklist", range: "A1:C1" });
  workbook.setCustomMetadata({ ...workbook.getCustomMetadata(), [marker]: { book: workbook.getId(), sheet: sheet.id, name: name.id } });
  const anchor = workbook.getSheetBySheetId(sheet.id)!.getRange("A1");
  anchor.setCustomMetaData({ [marker]: { name: name.id, offsets: [] } });
  await updateChecklist(api, workbook, rows);
}

/** Reconcile only enrolled cells. If someone's notes occupy the next row, leave them in place and use the next free row. */
export async function updateChecklist(api: FUniver, workbook: Workbook, rows: string[][]): Promise<boolean> {
  const target = workbook.getCustomMetadata()?.[marker];
  if (!target || target.book !== workbook.getId() || typeof target.sheet !== "string" || typeof target.name !== "string") return false;
  const sheet = workbook.getSheetBySheetId(target.sheet);
  const found = listRanges(workbook).names.find(name => name.id === target.name && name.sheet === target.sheet);
  if (!sheet || !found?.range) return false;
  const header = sheet.getRange(found.range);
  if (header.getHeight() !== 1 || header.getWidth() !== width || header.isPartOfMerge()) return false;
  const anchor = sheet.getRange(header.getRow(), header.getColumn(), 1, 1);
  const record = anchor.getCustomMetaData()?.[marker];
  if (record?.name !== target.name || !Array.isArray(record.offsets)) return false;
  const offsets: number[] = record.offsets;
  const at = (offset: number) => sheet.getRange(header.getRow() + offset, header.getColumn(), 1, width);
  const wanted = rows.length ? rows : [checklistHeaders];
  if (wanted.some(row => row.length !== width)) return false;
  // Structure may have changed inside the managed area. Never follow an old offset onto someone else's row.
  for (const [index, offset] of offsets.entries()) {
    if (!Number.isSafeInteger(offset) || offset <= (offsets[index - 1] ?? 0) || header.getRow() + offset >= sheet.getMaxRows()) return false;
    const range = at(offset);
    if (range.isPartOfMerge() || !range.getCellDatas()[0].every((cell, column) => cell?.custom?.[marker] === `${target.name}/${index}/${column}`)) return false;
  }

  const next = offsets.slice(0, wanted.length - 1);
  let offset = next.at(-1) ?? 0;
  while (next.length < wanted.length - 1) {
    offset++;
    if (header.getRow() + offset >= sheet.getMaxRows()) sheet.setRowCount(header.getRow() + offset + wanted.length - 1 - next.length);
    const candidate = at(offset);
    if (!candidate.isPartOfMerge() && candidate.getCellDatas()[0].every(cell => !cell || !Object.keys(cell).length)) next.push(offset);
  }

  let changed = next.length !== offsets.length;
  for (const [index, line] of wanted.entries()) {
    const range = index === 0 ? header : at(next[index - 1]);
    const cells = range.getCellDatas()[0];
    if (index <= offsets.length && line.every((value, column) => cells[column]?.v === value && !cells[column]?.f && !cells[column]?.p)) continue;
    range.setValues([line.map((v, column): ICellData => ({
      v, t: CellValueType.STRING, f: null, p: null,
      ...(index ? { custom: { ...cells[column]?.custom, [marker]: `${target.name}/${index - 1}/${column}` } } : {}),
    }))]);
    changed = true;
  }
  for (const previous of offsets.slice(next.length)) {
    const range = at(previous);
    range.clearContent();
    range.setValues([range.getCellDatas()[0].map((cell): ICellData => {
      const custom = { ...cell?.custom };
      delete custom[marker];
      return { v: null, t: null, custom: Object.keys(custom).length ? custom : null };
    })]);
  }
  if (next.length !== offsets.length) anchor.setCustomMetaData({ ...anchor.getCustomMetaData(), [marker]: { name: target.name, offsets: next } });
  if (changed) await api.getFormula().onCalculationResultApplied(20_000);
  return changed;
}
