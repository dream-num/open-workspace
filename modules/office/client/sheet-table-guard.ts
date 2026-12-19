import { Rectangle, type IRange } from "@univerjs/core";

export interface TableEligibilityInput {
  isGridSheet: boolean;
  range: IRange | undefined;
  hasAnyData: boolean;
  existingTableRanges: readonly IRange[];
  pivotTableRanges: readonly IRange[];
  mergedRanges: readonly IRange[];
}

/**
 * Determines whether the current Sheets selection can be converted to a table (Format › Convert to table).
 * Mirrors Google Sheets and Univer's SheetTableSelector rules: requires a grid sheet, at least 2 rows
 * containing data, and zero overlap with existing tables, pivot tables, or merged cells.
 */
export function isRangeConvertibleToTable(input: TableEligibilityInput): boolean {
  if (!input.isGridSheet || !input.range || !input.hasAnyData) return false;
  const { range } = input;
  if (range.endRow <= range.startRow) return false;
  for (const existing of input.existingTableRanges) {
    if (Rectangle.intersects(range, existing)) return false;
  }
  for (const pivot of input.pivotTableRanges) {
    if (Rectangle.intersects(range, pivot)) return false;
  }
  for (const merge of input.mergedRanges) {
    if (Rectangle.intersects(range, merge)) return false;
  }
  return true;
}
