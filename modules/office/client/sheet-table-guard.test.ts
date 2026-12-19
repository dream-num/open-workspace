import assert from "node:assert/strict";
import { test } from "node:test";
import { isRangeConvertibleToTable } from "./sheet-table-guard.ts";

const baseRange = { startRow: 0, endRow: 4, startColumn: 0, endColumn: 3 };

test("allows a multi-row range with data and no overlaps", () => {
  assert.equal(isRangeConvertibleToTable({
    isGridSheet: true,
    range: baseRange,
    hasAnyData: true,
    existingTableRanges: [],
    pivotTableRanges: [],
    mergedRanges: [],
  }), true);
});

test("rejects single-row ranges, empty ranges, chart sheets, and overlaps with tables, pivots or merges", () => {
  assert.equal(isRangeConvertibleToTable({
    isGridSheet: true,
    range: { startRow: 0, endRow: 0, startColumn: 0, endColumn: 3 },
    hasAnyData: true,
    existingTableRanges: [],
    pivotTableRanges: [],
    mergedRanges: [],
  }), false);

  assert.equal(isRangeConvertibleToTable({
    isGridSheet: true,
    range: baseRange,
    hasAnyData: false,
    existingTableRanges: [],
    pivotTableRanges: [],
    mergedRanges: [],
  }), false);

  assert.equal(isRangeConvertibleToTable({
    isGridSheet: true,
    range: baseRange,
    hasAnyData: true,
    existingTableRanges: [{ startRow: 3, endRow: 8, startColumn: 2, endColumn: 5 }],
    pivotTableRanges: [],
    mergedRanges: [],
  }), false);

  assert.equal(isRangeConvertibleToTable({
    isGridSheet: true,
    range: baseRange,
    hasAnyData: true,
    existingTableRanges: [],
    pivotTableRanges: [{ startRow: 2, endRow: 10, startColumn: 0, endColumn: 5 }],
    mergedRanges: [],
  }), false);

  assert.equal(isRangeConvertibleToTable({
    isGridSheet: true,
    range: baseRange,
    hasAnyData: true,
    existingTableRanges: [],
    pivotTableRanges: [],
    mergedRanges: [{ startRow: 0, endRow: 0, startColumn: 1, endColumn: 2 }],
  }), false);
});
