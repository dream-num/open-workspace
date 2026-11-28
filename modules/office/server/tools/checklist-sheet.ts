import { CellValueType, type ICellData } from "@univerjs/core";
import type { FUniver } from "@univerjs/core/facade";
import { checklistHeaders } from "./checklist-rows.ts";
import { listRanges, nameRange } from "./ranges.ts";
import { MOST_ROWS, type Workbook } from "./sheets.ts";

const marker = "openWorkspaceFirstDayChecklist";
const width = checklistHeaders.length;
const maxOccupiedRowsToProbe = 16;

/** Only creation enrolls a workbook, worksheet and native range. Renaming any of them preserves their ids. */
export async function initializeChecklist(api: FUniver, workbook: Workbook, rows: string[][]) {
  const { sheet, name } = nameRange(workbook, { name: "SetupChecklist", range: "A1:C1" });
  // A copied header can carry cell metadata as well. An independent native anchor follows structural edits
  // and distinguishes rebinding the visible range onto that copy from moving the original cells.
  const origin = nameRange(workbook, { name: "SetupChecklistAnchor", range: "A1" }).name;
  workbook.getDefinedName(origin.name)!.setHidden(true);
  workbook.setCustomMetadata({ ...workbook.getCustomMetadata(), [marker]: { book: workbook.getId(), sheet: sheet.id, name: name.id, anchor: origin.id } });
  const anchor = workbook.getSheetBySheetId(sheet.id)!.getRange("A1");
  anchor.setCustomMetaData({ [marker]: { name: name.id, offsets: [] } });
  await updateChecklist(api, workbook, rows);
}

/**
 * Reconcile only enrolled cells. False can mean the content already matched, or that a missing/ambiguous
 * binding or a full worksheet suspended refresh. In either case there are no mutations to publish.
 */
export async function updateChecklist(api: FUniver, workbook: Workbook, rows: string[][]): Promise<boolean> {
  const target = workbook.getCustomMetadata()?.[marker];
  if (!target || target.book !== workbook.getId() || typeof target.sheet !== "string" || typeof target.name !== "string") return false;
  const sheet = workbook.getSheetBySheetId(target.sheet);
  const names = listRanges(workbook).names;
  const named = (id: string) => names.find(name => name.id === id && name.sheet === target.sheet)?.range;
  const found = named(target.name), origin = named(target.anchor);
  if (!sheet || !found || !origin) return false;
  const header = sheet.getRange(found);
  if (header.getHeight() !== 1 || header.getWidth() !== width || header.isPartOfMerge()) return false;
  const anchor = sheet.getRange(origin);
  if (anchor.getHeight() !== 1 || anchor.getWidth() !== 1 || anchor.getRow() !== header.getRow() || anchor.getColumn() !== header.getColumn()) return false;
  const record = anchor.getCellData()?.custom?.[marker];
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
  let occupied = 0;
  while (next.length < wanted.length - 1) {
    offset++;
    const row = header.getRow() + offset;
    if (row >= MOST_ROWS) return false;
    if (row >= sheet.getMaxRows()) {
      next.push(offset);
      continue;
    }
    const candidate = at(offset);
    if (!candidate.isPartOfMerge() && candidate.getCellDatas()[0].every(cell => !cell || !Object.keys(cell).length)) {
      next.push(offset);
      continue;
    }
    if (++occupied < maxOccupiedRowsToProbe) continue;
    // A merged or populated column can extend to the sheet limit. Append past actual data and overlapping merges
    // in one step instead of probing each row. Other columns keep their contents and coordinates.
    const bottom = sheet.getMergeData().reduce((last, merge) => {
      const { startColumn, endColumn, endRow } = merge.getRange();
      return startColumn <= header.getLastColumn() && endColumn >= header.getColumn() ? Math.max(last, endRow) : last;
    }, sheet.getLastRow());
    const remaining = wanted.length - 1 - next.length;
    const first = Math.max(row, bottom) + 1;
    if (first + remaining > MOST_ROWS) return false;
    for (let index = 0; index < remaining; index++) next.push(first - header.getRow() + index);
    break;
  }

  const required = header.getRow() + (next.at(-1) ?? 0) + 1;
  if (required > sheet.getMaxRows()) sheet.setRowCount(required);
  let changed = next.length !== offsets.length;
  for (const [index, line] of wanted.entries()) {
    const range = index === 0 ? header : at(next[index - 1]);
    const cells = range.getCellDatas()[0];
    if (index <= offsets.length && line.every((value, column) => cells[column]?.v === value && !cells[column]?.f && !cells[column]?.p && !cells[column]?.si)) continue;
    range.setValues([line.map((v, column): ICellData => ({
      v, t: CellValueType.STRING, f: null, si: null, p: null,
      ...(index ? { custom: { ...cells[column]?.custom, [marker]: `${target.name}/${index - 1}/${column}` } } : {}),
    }))]);
    changed = true;
  }
  for (const previous of offsets.slice(next.length)) {
    const range = at(previous);
    range.clearContent();
    range.setValues([range.getCellDatas()[0].map((cell): ICellData => {
      const custom: Record<string, unknown> = { ...cell?.custom };
      delete custom[marker];
      return { v: null, t: null, custom: Object.keys(custom).length ? custom : null };
    })]);
  }
  if (next.length !== offsets.length) anchor.setCustomMetaData({ ...anchor.getCellData()?.custom, [marker]: { name: target.name, offsets: next } });
  if (changed) await api.getFormula().onCalculationResultApplied(20_000);
  return changed;
}
