import assert from "node:assert/strict";
import { test } from "node:test";
import type { IWorkbookData } from "@univerjs/core";
import { commitNotices } from "./commit-events.ts";

test("Office groups sparse literal edits, compares typed results and resolves named ranges at the revision", async () => {
  const snapshot = (name: string, value: number) => ({
    sheets: { a: { name, cellData: { 0: { 0: { v: value }, 1: { v: 7 } }, 1: { 0: { v: 1 }, 1: { v: 8 } } } } },
    resources: [{ name: "SHEET_DEFINED_NAME_PLUGIN", data: JSON.stringify({
      held: { id: "held", name: "Held", formulaOrRefString: "'Current sheet'!$B$1:$B$2" },
      away: { id: "away", name: "Away", formulaOrRefString: "'Current sheet'!$C$1" },
    }) }],
  }) as unknown as IWorkbookData;
  const write = (cellValue: object, extra?: object) => ({ id: "sheet.mutation.set-range-values", params: { subUnitId: "a", cellValue, ...extra } });
  const edits = [
    write({ 0: { 0: { v: 3 }, 1: { v: 7 }, 2: { s: "strong" }, 5: { f: "=A1+1" } }, 1: { 0: { v: 1 }, 1: { v: 8 } } }),
    write({ 10: { 0: { v: 42 } } }, { sourceFormulaData: { 10: { 0: { f: "=A1" } } } }),
  ];
  const called: number[] = [];
  const out = await commitNotices("file", 3, edits, async (rev) => {
    called.push(rev);
    return rev === 2 ? snapshot("Former sheet", 1) : snapshot("Current sheet", 3);
  });
  assert.deepEqual(called, [2, 3]);
  assert.deepEqual(out.map(({ type, data }) => [type, data.ranges, data.namedRangeIds]), [
    ["office.sheet.range.edited", [{ startRow: 0, endRow: 1, startColumn: 0, endColumn: 1 }], ["held"]],
    ["office.sheet.range.changed", [{ startRow: 0, endRow: 0, startColumn: 0, endColumn: 0 }], []],
  ]);
});

test("Office identifies a chart and a slide by their own IDs and a document body by its JSONX path", async () => {
  const chart = { id: "sheet.mutation.insert-chart", params: { subUnitId: "sheet", chartId: "one" } };
  const page = { id: "slide.mutation.add-slide-page", params: { slide: { id: "slide" } } };
  const edit = { id: "doc.mutation.rich-text-editing", params: { actions: ["body", { et: "text-x", e: [{ t: 1 }] }] } };
  const notices = await commitNotices("file", 6, [chart, chart, { id: "drawing.mutation.insert", params: { chartId: "one" } }, page, page, edit],
    async () => { throw Error("This revision does not need a sheet snapshot."); });
  assert.deepEqual(notices.map(({ type, data }) => [type, data]), [
    ["office.sheet.chart.added", { id: "file", revision: 6, sheetId: "sheet", chartId: "one" }],
    ["office.slide.page.added", { id: "file", revision: 6, pageId: "slide" }],
    ["office.doc.content.edited", { id: "file", revision: 6 }],
  ]);
  const removed = await commitNotices("file", 7, [chart, { id: "sheet.mutation.remove-chart", params: chart.params },
    page, { id: "slide.mutation.remove-slide-page", params: { subUnitId: "slide" } },
    { id: edit.id, params: { actions: ["documentStyle", { i: "body" }] } }], async () => { throw Error(); });
  assert.deepEqual(removed, []);
});

test("Office follows an edited cell across structure changes in the same committed revision", async () => {
  const rect = (row: number, column: number) => ({ startRow: row, endRow: row, startColumn: column, endColumn: column });
  const edits = [
    { id: "sheet.mutation.set-range-values", params: { subUnitId: "a", cellValue: { 2: { 1: { v: 5 } }, 4: { 2: { v: 8 } } } } },
    { id: "sheet.mutation.insert-row", params: { subUnitId: "a", range: { ...rect(0, 0), endColumn: 19 } } },
    { id: "sheet.mutation.remove-rows", params: { subUnitId: "a", range: { ...rect(5, 0), endColumn: 19 } } },
    { id: "sheet.mutation.move-range", params: { from: { subUnitId: "a" }, to: { subUnitId: "b" }, fromRange: rect(3, 1), toRange: rect(6, 2) } },
  ];
  const notices = await commitNotices("file", 8, edits, async (at) => ({ sheets: { a: { name: "First" },
    b: { name: "Second", cellData: at === 8 ? { 6: { 2: { v: 5 } } } : {} } } }) as unknown as IWorkbookData);
  assert.deepEqual(notices.map(({ data }) => [data.sheetId, data.ranges]), [["b", [rect(6, 2)]], ["b", [rect(6, 2)]]]);
});
